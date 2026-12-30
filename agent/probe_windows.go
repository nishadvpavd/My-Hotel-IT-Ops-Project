package main

import (
	"encoding/binary"
	"fmt"
	"net/netip"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const connRefused = windows.WSAECONNREFUSED

var (
	iphlpapi            = windows.NewLazySystemDLL("iphlpapi.dll")
	procIcmpCreateFile  = iphlpapi.NewProc("IcmpCreateFile")
	procIcmpCloseHandle = iphlpapi.NewProc("IcmpCloseHandle")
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
