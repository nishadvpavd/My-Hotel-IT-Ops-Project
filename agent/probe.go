package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"syscall"
	"time"
)

const (
	pingWait = 1500 * time.Millisecond
	portWait = 2500 * time.Millisecond // Windows needs over a second to notice a refused connection
)

// Ports that are likely to answer on a device that ignores pings.
var usualPorts = map[string][]int{
	"computer": {445, 135, 3389}, "laptop": {445, 135, 3389}, "pos": {445, 135, 3389}, "server": {445, 443, 22, 3389},
	"printer": {9100, 631, 80}, "camera": {554, 80, 443}, "tv": {80, 443, 8080},
}

// probe tells whether a device answers, and how fast. It sends one ping, and only without an answer
// tries to open a connection. Nothing is sent over that connection.
func probe(ctx context.Context, t target) (time.Duration, bool) {
	if took, err := ping(t.IP, pingWait); err == nil {
		return took, true
	}
	ports := usualPorts[t.Kind]
	if ports == nil {
		ports = []int{80, 443, 22}
	}
	if t.Port > 0 {
		ports = append([]int{t.Port}, ports...)
	}
	ctx, cancel := context.WithTimeout(ctx, portWait)
	defer cancel()
	answers := make(chan time.Duration, len(ports))
	for _, p := range ports {
		go func() {
			if took, ok := knock(ctx, t.IP, p); ok {
				answers <- took
			} else {
				answers <- -1
			}
		}()
	}
	for range ports {
		if took := <-answers; took >= 0 {
			return took, true
		}
	}
	return 0, false
}

// knock counts a refused connection as an answer: the device is there, only the port is closed.
func knock(ctx context.Context, ip netip.Addr, port int) (time.Duration, bool) {
	start := time.Now()
	c, err := (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(ip.String(), strconv.Itoa(port)))
	if err == nil {
		c.Close()
		return time.Since(start), true
	}
	return time.Since(start), errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, connRefused)
}
