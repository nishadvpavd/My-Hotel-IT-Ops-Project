package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var (
	kernel32               = windows.NewLazySystemDLL("kernel32.dll")
	procFirmwareTable      = kernel32.NewProc("GetSystemFirmwareTable")
	procGlobalMemoryStatus = kernel32.NewProc("GlobalMemoryStatusEx")
	procSystemTimes        = kernel32.NewProc("GetSystemTimes")
)

// Everything stays in Program Files, where only administrators can write.
func configDir() string {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		dir = `C:\Program Files`
	}
	return filepath.Join(dir, "ITOps Agent")
}
func programPath() string { return filepath.Join(configDir(), "itops-agent.exe") }

// adminsOnly leaves access to the system and to administrators, so other users cannot read the key.
func adminsOnly(path string) error {
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;SY)(A;;FA;;;BA)")
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}

// lockKey encrypts the key with Windows' own data protection for this computer, so a copy of the
// settings file, for example in a backup, is of no use elsewhere.
func lockKey(key string) (string, error) {
	in := []byte(key)
	out, err := protect(in, true)
	return base64.StdEncoding.EncodeToString(out), err
}

func unlockKey(locked string) (string, error) {
	in, err := base64.StdEncoding.DecodeString(locked)
	if err != nil {
		return "", err
	}
	out, err := protect(in, false)
	return string(out), err
}

func protect(in []byte, lock bool) ([]byte, error) {
	if len(in) == 0 {
		return nil, errors.New("there is no key")
	}
	src, dst := windows.DataBlob{Size: uint32(len(in)), Data: &in[0]}, windows.DataBlob{}
	var err error
	if lock {
		err = windows.CryptProtectData(&src, nil, nil, 0, nil, windows.CRYPTPROTECT_LOCAL_MACHINE|windows.CRYPTPROTECT_UI_FORBIDDEN, &dst)
	} else {
		err = windows.CryptUnprotectData(&src, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &dst)
	}
	if err != nil {
		return nil, err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(dst.Data)))
	return bytes.Clone(unsafe.Slice(dst.Data, dst.Size)), nil
}

func requireAdmin() error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return errors.New("run this as administrator")
	}
	return nil
}

func readHardware() hardware {
	const provider = 0x52534D42 // "RSMB"
	size, _, _ := procFirmwareTable.Call(provider, 0, 0, 0)
	if size <= 8 {
		return hardware{}
	}
	buf := make([]byte, size)
	n, _, _ := procFirmwareTable.Call(provider, 0, uintptr(unsafe.Pointer(&buf[0])), size)
	if n <= 8 || n > size {
		return hardware{}
	}
	return parseSMBIOS(buf[8:n]) // after Windows' own 8 byte header
}

type system struct{ kind, os, osVersion, cpu string }

func readSystem(hw hardware) system {
	s := system{kind: "computer", os: "Windows"}
	if hw.laptop() {
		s.kind = "laptop"
	}
	v := windows.RtlGetVersion()
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SOFTWARE\Microsoft\Windows NT\CurrentVersion`, registry.QUERY_VALUE); err == nil {
		defer k.Close()
		if name, _, err := k.GetStringValue("ProductName"); err == nil {
			s.os = name
		}
		release, _, _ := k.GetStringValue("DisplayVersion")
		patch, _, _ := k.GetIntegerValue("UBR")
		s.osVersion = strings.TrimSpace(fmt.Sprintf("%s %d.%d.%d.%d", release, v.MajorVersion, v.MinorVersion, v.BuildNumber, patch))
	}
	if v.ProductType != 1 { // 1 is a workstation, the others are servers
		s.kind = "server"
	} else if v.BuildNumber >= 22000 { // Windows 11 still calls itself Windows 10 here
		s.os = strings.Replace(s.os, "Windows 10", "Windows 11", 1)
	}
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE); err == nil {
		defer k.Close()
		name, _, _ := k.GetStringValue("ProcessorNameString")
		s.cpu = strings.TrimSpace(name)
	}
	return s
}

func readMemory() (memory, error) {
	var m struct {
		length, load                                                  uint32
		total, avail, totalPage, availPage, totalVirt, availVirt, ext uint64
	}
	m.length = uint32(unsafe.Sizeof(m))
	if ok, _, err := procGlobalMemoryStatus.Call(uintptr(unsafe.Pointer(&m))); ok == 0 {
		return memory{}, err
	}
	return memory{TotalBytes: m.total, UsedBytes: m.total - m.avail}, nil
}

func readCPU() (cpuTimes, error) {
	var idle, kernel, user windows.Filetime
	if ok, _, err := procSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user))); ok == 0 {
		return cpuTimes{}, err
	}
	n := func(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }
	total := n(kernel) + n(user) // kernel time includes idle time
	return cpuTimes{busy: total - min(n(idle), total), total: total}, nil
}

func readUptime() time.Duration { return windows.DurationSinceBoot() }

func readVolumes() []disk {
	mask, err := windows.GetLogicalDrives()
	if err != nil {
		return nil
	}
	var out []disk
	for i := range 26 {
		if mask&(1<<i) == 0 {
			continue
		}
		name := string(rune('A'+i)) + ":"
		root, _ := windows.UTF16PtrFromString(name + `\`)
		if windows.GetDriveType(root) != windows.DRIVE_FIXED {
			continue
		}
		var free, total uint64
		if windows.GetDiskFreeSpaceEx(root, nil, &total, &free) != nil || total == 0 {
			continue // for example a locked BitLocker drive
		}
		out = append(out, disk{Name: name, TotalBytes: total, FreeBytes: &free})
	}
	return out
}

// Windows offers disk health through its storage management classes, which PowerShell can read without extra software.
const healthQuery = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false
$bad=@{}
try { $drives=@(Get-CimInstance Win32_DiskDrive)
  foreach($p in Get-CimInstance -Namespace root\wmi MSStorageDriver_FailurePredictStatus){ if($p.PredictFailure){ foreach($d in $drives){ if($p.InstanceName -like ([WildcardPattern]::Escape($d.PNPDeviceID)+'*')){ $bad["$($d.Index)"]=$true } } } } } catch {}
$disks=@(foreach($d in Get-PhysicalDisk){
  $c=$null; try { $c=$d|Get-StorageReliabilityCounter } catch {}
  [pscustomobject]@{Number="$($d.DeviceId)";Name="$($d.FriendlyName)";Serial="$($d.SerialNumber)";Size=[uint64]$d.Size
    Media=[int]$d.CimInstanceProperties['MediaType'].Value;Health=[int]$d.CimInstanceProperties['HealthStatus'].Value
    Wear=$c.Wear;Temperature=$c.Temperature;Predict=[bool]$bad["$($d.DeviceId)"]} })
$volumes=@(foreach($p in Get-Partition){ if("$($p.DriveLetter)" -match '^[A-Z]$'){ [pscustomobject]@{Letter="$($p.DriveLetter)";Disk="$($p.DiskNumber)"} } })
ConvertTo-Json -Compress -Depth 4 ([pscustomobject]@{Disks=$disks;Volumes=$volumes})`

func readDiskHealth() (diskHealth, error) {
	out, err := powershell(healthQuery, 90*time.Second)
	if err != nil {
		return diskHealth{}, err
	}
	return parseDiskHealth(out)
}

func powershell(query string, limit time.Duration) ([]byte, error) {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(dir, `WindowsPowerShell\v1.0\powershell.exe`), "-NoProfile", "-NonInteractive", "-Command", query)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.WaitDelay = 5 * time.Second
	cmd.Dir = dir
	cmd.Env = os.Environ()
	out, err := cmd.Output()
	var x *exec.ExitError
	if errors.As(err, &x) {
		return nil, fmt.Errorf("%w %.300s", err, x.Stderr)
	}
	return out, err
}
