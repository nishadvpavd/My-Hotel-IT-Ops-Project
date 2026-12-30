package main

import (
	"encoding/binary"
	"math/rand/v2"
	"net"
	"net/netip"
	"os"
	"syscall"
	"time"
)

const connRefused = syscall.ECONNREFUSED

// ping sends one ICMP echo request. The service runs as root, which this needs.
func ping(ip netip.Addr, wait time.Duration) (time.Duration, error) {
	c, err := net.DialIP("ip4:icmp", nil, &net.IPAddr{IP: ip.AsSlice()})
	if err != nil {
		return 0, err
	}
	defer c.Close()
	id := rand.Uint32() // identifier and sequence number together
	msg := make([]byte, 40)
	msg[0] = 8
	binary.BigEndian.PutUint32(msg[4:], id)
	binary.BigEndian.PutUint16(msg[2:], checksum(msg))
	start := time.Now()
	c.SetDeadline(start.Add(wait))
	if _, err := c.Write(msg); err != nil {
		return 0, err
	}
	buf := make([]byte, 1500)
	for {
		n, from, err := c.ReadFrom(buf)
		if err != nil {
			return 0, err
		}
		if a, ok := from.(*net.IPAddr); ok && n >= 8 && a.IP.Equal(ip.AsSlice()) && buf[0] == 0 && binary.BigEndian.Uint32(buf[4:]) == id {
			return time.Since(start), nil
		}
	}
}

func checksum(b []byte) uint16 {
	sum := uint32(0)
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(binary.BigEndian.Uint16(b[i:]))
	}
	for sum > 0xffff {
		sum = sum>>16 + sum&0xffff
	}
	return ^uint16(sum)
}

func neighbours() ([]neighbour, error) {
	raw, err := os.ReadFile("/proc/net/arp")
	return parseARP(string(raw)), err
}
