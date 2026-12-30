package main

import (
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const connRefused = windows.WSAECONNREFUSED

var (
	iphlpapi            = windows.NewLazySystemDLL("iphlpapi.dll")
	procIcmpCreateFile  = iphlpapi.NewProc("IcmpCreateFile")
	procIcmpCloseHandle = iphlpapi.NewProc("IcmpCloseHandle")
	procGetIpNetTable   = iphlpapi.NewProc("GetIpNetTable")
	procIcmpSendEcho    = iphlpapi.NewProc("IcmpSendEcho")
)

// ping uses Windows' own ping function, which needs no special rights.
func ping(ip netip.Addr, wait time.Duration) (time.Duration, error) {
	h, _, err := procIcmpCreateFile.Call()
	if windows.Handle(h) == windows.InvalidHandle {
		return 0, err
	}
	defer procIcmpCloseHandle.Call(h)
	address := ip.As4()
	data := make([]byte, 32)
	reply := make([]uint64, 32) // an ICMP_ECHO_REPLY, the data and room for an error message
	start := time.Now()
	n, _, err := procIcmpSendEcho.Call(h, uintptr(binary.NativeEndian.Uint32(address[:])), uintptr(unsafe.Pointer(&data[0])), uintptr(len(data)), 0,
		uintptr(unsafe.Pointer(&reply[0])), uintptr(len(reply)*8), uintptr(wait.Milliseconds()))
	took := time.Since(start)
	runtime.KeepAlive(data)
	if n == 0 {
		return 0, err
	}
	// The second number is the status. A router's "not reachable" also arrives as a reply.
	if status := uint32(reply[0] >> 32); status != 0 {
		return 0, fmt.Errorf("ping status %d", status)
	}
	return took, nil
}

// neighbours reads Windows' table of the devices in the same network.
func neighbours() ([]neighbour, error) {
	type row struct {
		card, length uint32
		mac          [8]byte
		ip           [4]byte
		state        uint32
	}
	size := uint32(64 << 10)
	for range 5 { // the table can grow between two calls
		buf := make([]uint32, size/4+1)
		size = uint32(len(buf) * 4)
		r, _, _ := procGetIpNetTable.Call(uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0)
		switch syscall.Errno(r) {
		case windows.ERROR_INSUFFICIENT_BUFFER:
			continue
		case windows.ERROR_NO_DATA:
			return nil, nil
		case 0:
		default:
			return nil, syscall.Errno(r)
		}
		n := min(int(buf[0]), (len(buf)-1)*4/int(unsafe.Sizeof(row{})))
		if n == 0 {
			return nil, nil
		}
		var out []neighbour
		for _, x := range unsafe.Slice((*row)(unsafe.Pointer(&buf[1])), n) {
			if x.length == 6 && x.state != 2 { // 2: no longer valid
				out = append(out, neighbour{MAC: net.HardwareAddr(x.mac[:6]).String(), IP: netip.AddrFrom4(x.ip)})
			}
		}
		return out, nil
	}
	return nil, windows.ERROR_INSUFFICIENT_BUFFER
}
