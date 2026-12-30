package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gosnmp/gosnmp"
)

func TestNetworkWatch(t *testing.T) {
	list, err := parseList([]byte("name,type,ip\nOffice,network,10.1.10.7/28\nBig,network,10.9.0.0/16\nCore,switch,10.1.99.2\nLobby,printer,10.1.10.3\n"))
	if err != nil || countList(list) != "2 devices and 2 networks" || list[0].Net.String() != "10.1.10.0/28" {
		t.Fatal(list, err)
	}
	for _, bad := range []string{"10.1.10.0", "10.0.0.0/8", "10.1.1.1/32", "fd00::/64", "10.1.10.0/24\nb,network,10.1.10.9/24"} {
		if _, err := parseList([]byte("name,type,ip\na,network," + bad)); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	n := newNetworkWatch("")
	var pings, lookups atomic.Int32
	n.sweep = func(context.Context, netip.Addr) { pings.Add(1) }
	at := func(mac, ip string) neighbour { return neighbour{MAC: mac, IP: netip.MustParseAddr(ip)} }
	n.local = func() ([]neighbour, error) {
		return []neighbour{at("00:11:22:33:44:55", "10.1.10.3"), at("00:11:22:33:44:66", "192.168.50.9"), at("ff:ff:ff:ff:ff:ff", "10.1.10.15"), at("01:00:5e:00:00:16", "10.1.10.14"), at("00:00:00:00:00:00", "10.1.10.4")}, nil
	}
	n.remote = func(_ context.Context, r target) ([]neighbour, error) {
		if r.Name != "Core" {
			t.Errorf("%s was asked", r.Name)
		}
		return []neighbour{at("00:11:22:33:44:55", "10.1.10.3"), at("0a:11:22:33:44:77", "10.9.4.4")}, nil
	}
	n.lookup = func(context.Context, netip.Addr) string { lookups.Add(1); return "x.hotel" }
	n.use(list)

	var got []string
	online := false
	deliver := func(s seen) error {
		if !online {
			return errors.New("offline")
		}
		raw, _ := json.Marshal(s)
		got = append(got, string(raw))
		return nil
	}
	rounds := func() {
		for range 50 {
			n.step(context.Background(), deliver)
			time.Sleep(time.Millisecond)
		}
	}
	rounds()
	online = true
	rounds()
	want := `{"networks":[{"name":"Office","cidr":"10.1.10.0/28","found":1},{"name":"Big","cidr":"10.9.0.0/16","found":1}],"devices":[{"mac":"00:11:22:33:44:55","ip":"10.1.10.3","name":"x.hotel"},{"mac":"0a:11:22:33:44:77","ip":"10.9.4.4","name":"x.hotel"}]}`
	if len(got) != 1 || got[0] != want { // once, after the console is back, and nothing from a network outside the list
		t.Errorf("got %v", got)
	}
	if pings.Load() != 14 || lookups.Load() != 2 {
		t.Errorf("%d pings, %d lookups", pings.Load(), lookups.Load())
	}
	n.next = time.Time{}
	rounds()
	if len(got) != 2 || lookups.Load() != 2 {
		t.Errorf("%d looks, %d lookups", len(got), lookups.Load())
	}
}

func TestReadARP(t *testing.T) {
	table := []gosnmp.SnmpPDU{
		{Name: ".1.3.6.1.2.1.4.22.1.2.3.10.1.10.3", Type: gosnmp.OctetString, Value: "\x00\x11\x22\x33\x44\x55"},
		{Name: ".1.3.6.1.2.1.4.22.1.2.12.10.1.10.4", Type: gosnmp.OctetString, Value: "short"},
		{Name: ".1.3.6.1.2.1.4.22.1.3.3.10.1.10.3", Type: gosnmp.Integer, Value: 1},
	}
	got, err := readARP(context.Background(), netip.MustParseAddr("127.0.0.1"), fakeSNMP(t, gosnmp.Version2c, "public", table), "public")
	if err != nil || len(got) != 1 || got[0].MAC != "00:11:22:33:44:55" || got[0].IP.String() != "10.1.10.3" {
		t.Error(got, err)
	}
	got = parseARP("IP address       HW type     Flags       HW address            Mask     Device\n10.0.0.1  0x1  0x2  AA:BB:cc:00:00:01  *  eth0\n10.0.0.2  0x1  0x0  00:00:00:00:00:00  *  eth0\n")
	if len(got) != 1 || got[0].MAC != "aa:bb:cc:00:00:01" {
		t.Error(got)
	}
	if list, err := neighbours(); err != nil {
		t.Error(err)
	} else {
		t.Logf("%d neighbours of this computer: %v", len(list), list)
	}
}
