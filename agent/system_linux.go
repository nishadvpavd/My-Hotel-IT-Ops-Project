package main

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

func configDir() string   { return "/etc/itops-agent" }
func programPath() string { return "/opt/itops-agent/itops-agent" }

const unitPath = "/etc/systemd/system/itops-agent.service"

const unit = `[Unit]
Description=Hotel IT Operations monitoring agent
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/opt/itops-agent/itops-agent run
Restart=always
RestartSec=30
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=read-only

[Install]
WantedBy=multi-user.target
`

func adminsOnly(path string) error { return os.Chmod(path, 0o600) }

// systemd offers nothing on every supported version that would add to the file's permissions.
func lockKey(key string) (string, error)   { return key, nil }
func unlockKey(key string) (string, error) { return key, nil }

func requireAdmin() error {
	if os.Geteuid() != 0 {
		return errors.New("run this with sudo")
	}
	return nil
}

func systemctl(args ...string) error {
	if out, err := exec.Command("systemctl", args...).CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl %s: %w %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func serviceState() string {
	out, _ := exec.Command("systemctl", "is-active", "itops-agent").Output()
	return strings.TrimSpace(string(out))
}

func stopService() error {
	if _, err := os.Stat(unitPath); err != nil {
		return nil
	}
	return systemctl("stop", "itops-agent")
}

func addService(string) error {
	if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
		return err
	}
	if err := systemctl("daemon-reload"); err != nil {
		return err
	}
	return systemctl("enable", "--now", "itops-agent")
}

func removeService() error {
	if _, err := os.Stat(unitPath); err != nil {
		return errors.New("the agent is not installed")
	}
	if err := systemctl("disable", "--now", "itops-agent"); err != nil {
		return err
	}
	return errors.Join(os.Remove(unitPath), systemctl("daemon-reload"), os.RemoveAll("/opt/itops-agent"), os.RemoveAll(configDir()))
}

func openedByHand() { fmt.Printf(usage, version) }

// runAsService handles "run", which systemd uses. The log goes to the journal.
func runAsService() (bool, error) {
	if len(os.Args) != 2 || os.Args[1] != "run" {
		return false, nil
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	cfg, err := loadConfig(configPath())
	if err != nil {
		return true, err
	}
	a, err := newAgent(cfg)
	if err != nil {
		return true, err
	}
	events := make(chan event, 1)
	go func() {
		<-signals
		// systemd stops the agent the same way in both cases, but knows whether the computer is going down.
		out, _ := exec.Command("systemctl", "is-system-running").Output()
		if strings.TrimSpace(string(out)) == "stopping" {
			events <- evShutdown
		} else {
			events <- evStop
		}
	}()
	a.run(events)
	return true, nil
}

func readHardware() hardware {
	raw, err := os.ReadFile("/sys/firmware/dmi/tables/DMI")
	if err != nil {
		return hardware{}
	}
	return parseSMBIOS(raw)
}

type system struct{ kind, os, osVersion, cpu string }

func readSystem(hw hardware) system {
	s := system{kind: "server", os: "Linux", osVersion: runtime.GOARCH}
	if hw.laptop() {
		s.kind = "laptop"
	}
	if v := fileValue("/etc/os-release", "PRETTY_NAME", "="); v != "" {
		s.os = strings.Trim(v, `"`)
	}
	if raw, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		s.osVersion = "Linux " + strings.TrimSpace(string(raw))
	}
	s.cpu = fileValue("/proc/cpuinfo", "model name", ":")
	return s
}

func fileValue(path, key, sep string) string {
	raw, _ := os.ReadFile(path)
	for line := range strings.Lines(string(raw)) {
		if k, v, ok := strings.Cut(line, sep); ok && strings.TrimSpace(k) == key {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func readMemory() (memory, error) {
	kb := func(key string) uint64 {
		n, _ := strconv.ParseUint(strings.TrimSuffix(fileValue("/proc/meminfo", key, ":"), " kB"), 10, 64)
		return n << 10
	}
	total, free := kb("MemTotal"), kb("MemAvailable")
	if total == 0 || free > total {
		return memory{}, errors.New("unexpected /proc/meminfo")
	}
	return memory{TotalBytes: total, UsedBytes: total - free}, nil
}

func readCPU() (cpuTimes, error) {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return cpuTimes{}, err
	}
	first, _, _ := strings.Cut(string(raw), "\n")
	return parseCPU(first)
}

func parseCPU(line string) (cpuTimes, error) {
	f := strings.Fields(line)
	if len(f) < 9 || f[0] != "cpu" {
		return cpuTimes{}, errors.New("unexpected /proc/stat")
	}
	var t cpuTimes
	for i, x := range f[1:9] { // the guest columns after these are already counted in user time
		n, err := strconv.ParseUint(x, 10, 64)
		if err != nil {
			return t, err
		}
		t.total += n
		if i != 3 && i != 4 { // idle and waiting for a disk
			t.busy += n
		}
	}
	return t, nil
}

func readUptime() time.Duration {
	raw, _ := os.ReadFile("/proc/uptime")
	first, _, _ := strings.Cut(string(raw), " ")
	s, _ := strconv.ParseFloat(first, 64)
	return time.Duration(s * float64(time.Second))
}

func readVolumes() []disk {
	f, err := os.Open("/proc/self/mounts")
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []disk
	seen := map[string]bool{}
	for sc := bufio.NewScanner(f); sc.Scan(); {
		p := strings.Fields(sc.Text())
		if len(p) < 3 || seen[p[0]] || !(strings.HasPrefix(p[0], "/dev/") || p[2] == "zfs") || strings.HasPrefix(p[0], "/dev/loop") || p[2] == "squashfs" || p[2] == "iso9660" {
			continue
		}
		var st syscall.Statfs_t
		mount := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\134`, `\`).Replace(p[1])
		if syscall.Statfs(mount, &st) != nil || st.Blocks == 0 {
			continue
		}
		seen[p[0]] = true
		// Space kept for root is not free for programs, so it counts as used, as in df.
		size, free := uint64(st.Bsize), uint64(st.Bavail)*uint64(st.Bsize)
		out = append(out, disk{Name: mount, TotalBytes: st.Blocks * size, FreeBytes: &free})
	}
	return out
}

// readDiskHealth is not built for Linux, so no health is reported there.
func readDiskHealth() (diskHealth, error) { return diskHealth{}, nil }
