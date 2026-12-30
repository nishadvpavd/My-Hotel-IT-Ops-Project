package main

import (
	"context"
	"encoding/binary"
	"log"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Watching networks for devices that nobody knows. A device is told by its MAC address. That comes from
// this computer's own neighbour table for the network it is in, and over SNMP from the switches and
// firewalls in the device list for the others, because a router does not pass MAC addresses on.

const (
	lookEvery    = 15 * time.Minute
	largestSweep = 8192 // addresses to ping in one go. Larger networks are only read from the tables.
	pingsAtOnce  = 64
	mostSeen     = 5000
)

type seen struct {
	Networks []seenNetwork `json:"networks"`
	Devices  []neighbour   `json:"devices"`
}

type seenNetwork struct {
	Name  string `json:"name"`
	CIDR  string `json:"cidr"`
	Found int    `json:"found"`
}

type neighbour struct {
	MAC  string     `json:"mac"`
	IP   netip.Addr `json:"ip"`
	Name string     `json:"name,omitempty"`
}

type networkWatch struct {
	networks, routers []target
	next              time.Time
	result            chan seen // not nil while a look is under way
	waiting           *seen     // found, but not yet accepted by the console
	names             map[string]string

	sweep  func(context.Context, netip.Addr)
	local  func() ([]neighbour, error)
	remote func(context.Context, target) ([]neighbour, error)
	lookup func(context.Context, netip.Addr) string
}

func newNetworkWatch(community string) *networkWatch {
	return &networkWatch{names: map[string]string{}, local: neighbours, lookup: reverseName,
		sweep:  func(_ context.Context, ip netip.Addr) { ping(ip, time.Second) },
		remote: func(ctx context.Context, t target) ([]neighbour, error) { return readARP(ctx, t.IP, 161, community) }}
}

func (n *networkWatch) use(list []target) {
	n.networks, n.routers, n.next, n.waiting = nil, nil, time.Time{}, nil
	for _, t := range list {
		switch t.Kind {
		case "network":
			n.networks = append(n.networks, t)
		case "switch", "firewall", "other": // these may route between networks
			n.routers = append(n.routers, t)
		}
	}
}

// step starts a look when it is time, and delivers the result of the last one. It never waits for a look.
func (n *networkWatch) step(ctx context.Context, deliver func(seen) error) {
	if n.result != nil {
		select {
		case s := <-n.result:
			n.result = nil
			if len(s.Networks) == len(n.networks) { // otherwise the list changed meanwhile
				n.waiting = &s
			}
		default:
		}
	}
	if n.waiting != nil && deliver(*n.waiting) == nil {
		n.waiting = nil
	}
	if n.result == nil && len(n.networks) > 0 && time.Now().After(n.next) {
		n.next = time.Now().Add(lookEvery)
		n.result = make(chan seen, 1)
		go func(result chan seen, networks, routers []target) { result <- n.look(ctx, networks, routers) }(n.result, n.networks, n.routers)
	}
}

func (n *networkWatch) look(ctx context.Context, networks, routers []target) seen {
	var wg sync.WaitGroup
	slots, left := make(chan struct{}, pingsAtOnce), largestSweep
	for _, t := range networks {
		size := 1 << (32 - t.Net.Bits())
		if size > left {
			continue
		}
		left -= size
		// A ping makes this computer, or the router, look up the MAC address, even when the device ignores the ping itself.
		for ip := t.Net.Addr().Next(); t.Net.Contains(ip.Next()) && ctx.Err() == nil; ip = ip.Next() {
			slots <- struct{}{}
			wg.Go(func() { n.sweep(ctx, ip); <-slots })
		}
	}
	wg.Wait()

	found := map[string]neighbour{}
	counts := make([]int, len(networks))
	add := func(list []neighbour) {
		for _, d := range list {
			at := slices.IndexFunc(networks, func(t target) bool { return t.Net.Contains(d.IP) })
			if _, known := found[d.MAC]; at < 0 || known || !realMAC(d.MAC) || len(found) == mostSeen {
				continue
			}
			found[d.MAC] = d
			counts[at]++
		}
	}
	if list, err := n.local(); err == nil {
		add(list)
	} else {
		log.Printf("The neighbour table could not be read: %v", err)
	}
	lists := make([][]neighbour, len(routers))
	inParallel(len(routers), func(i int) { lists[i], _ = n.remote(ctx, routers[i]) })
	for _, list := range lists {
		add(list)
	}

	s := seen{Networks: []seenNetwork{}, Devices: []neighbour{}}
	for i, t := range networks {
		s.Networks = append(s.Networks, seenNetwork{t.Name, t.Net.String(), counts[i]})
	}
	for _, d := range found {
		s.Devices = append(s.Devices, d)
	}
	slices.SortFunc(s.Devices, func(a, b neighbour) int { return a.IP.Compare(b.IP) })
	n.addNames(ctx, s.Devices)
	return s
}

// addNames asks the hotel's DNS server once for each device and address. Only one look runs at a time.
func (n *networkWatch) addNames(ctx context.Context, list []neighbour) {
	names := make([]string, len(list))
	inParallel(len(list), func(i int) {
		if name, ok := n.names[list[i].MAC+list[i].IP.String()]; ok {
			names[i] = name
		} else {
			names[i] = n.lookup(ctx, list[i].IP)
		}
	})
	n.names = map[string]string{}
	for i := range list {
		list[i].Name = names[i]
		n.names[list[i].MAC+list[i].IP.String()] = names[i]
	}
}

func reverseName(ctx context.Context, ip netip.Addr) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	names, _ := net.DefaultResolver.LookupAddr(ctx, ip.String())
	if len(names) == 0 {
		return ""
	}
	return words([]byte(strings.TrimSuffix(names[0], ".")))
}

// realMAC refuses empty, broadcast and group addresses.
func realMAC(s string) bool {
	m, err := net.ParseMAC(s)
	return err == nil && len(m) == 6 && m[0]&1 == 0 && binary.BigEndian.Uint32(m[2:]) != 0
}

const oidARP = "1.3.6.1.2.1.4.22.1.2"

func readARP(ctx context.Context, ip netip.Addr, port uint16, community string) (out []neighbour, err error) {
	err = withSNMP(ctx, ip, port, community, mostSeen, func(walk walker) error {
		list, err := walk(oidARP)
		if err != nil {
			return err
		}
		out = nil
		for _, e := range list { // the index is the port of the router, a dot and the address
			_, address, _ := strings.Cut(e.index, ".")
			a, err := netip.ParseAddr(address)
			mac, ok := e.value.([]byte)
			if err == nil && ok && len(mac) == 6 {
				out = append(out, neighbour{MAC: net.HardwareAddr(mac).String(), IP: a})
			}
		}
		return nil
	})
	return out, err
}

// parseARP reads Linux' /proc/net/arp.
func parseARP(raw string) (out []neighbour) {
	for line := range strings.Lines(raw) {
		f := strings.Fields(line)
		if len(f) < 6 {
			continue
		}
		flags, _ := strconv.ParseUint(strings.TrimPrefix(f[2], "0x"), 16, 32)
		if ip, err := netip.ParseAddr(f[0]); err == nil && flags&2 != 0 { // 2: the address was answered
			out = append(out, neighbour{MAC: strings.ToLower(f[3]), IP: ip})
		}
	}
	return
}
