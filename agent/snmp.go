package main

import (
	"context"
	"errors"
	"math"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/gosnmp/gosnmp"
)

const defaultCommunity = "public"

// details are what a device says about itself over SNMP. They are only read, never set.
type details struct {
	name, description, serial, model string
	uptime                           time.Duration
	supplies                         []supply
	errors                           []string // nil when the device did not say, empty when nothing is wrong
}

const (
	oidDescription  = "1.3.6.1.2.1.1.1.0"
	oidUptime       = "1.3.6.1.2.1.1.3.0"
	oidName         = "1.3.6.1.2.1.1.5.0"
	oidChassis      = "1.3.6.1.2.1.47.1.1.1.1.11" // serial number of each part, the first one is the device
	oidChassisModel = "1.3.6.1.2.1.47.1.1.1.1.13"
	oidDeviceName   = "1.3.6.1.2.1.25.3.2.1.3"
	oidErrorState   = "1.3.6.1.2.1.25.3.5.1.2"
	oidPrinter      = "1.3.6.1.2.1.43.5.1.1.17" // serial number
	oidSupplyName   = "1.3.6.1.2.1.43.11.1.1.6"
	oidSupplyMax    = "1.3.6.1.2.1.43.11.1.1.8"
	oidSupplyLevel  = "1.3.6.1.2.1.43.11.1.1.9"
)

// The bits of hrPrinterDetectedErrorState in their order. An empty name is not reported: low paper and
// a nearly full output tray are daily life.
var printerErrors = []string{"", "noPaper", "lowToner", "noToner", "doorOpen", "jammed", "offline", "serviceRequested",
	"inputTrayMissing", "outputTrayMissing", "markerSupplyMissing", "", "outputFull", "", ""}

type entry struct {
	index string
	value any
}

// walker reads one column of a table. It returns no entries when the device does not have it.
type walker func(oid string) ([]entry, error)

var errEnough = errors.New("enough")

func readSNMP(ctx context.Context, ip netip.Addr, port uint16, community, kind string) (d details, err error) {
	err = withSNMP(ctx, ip, port, community, 64, func(walk walker) (err error) {
		d, err = describeSNMP(walk, kind)
		return
	})
	return
}

// withSNMP calls use with a way to read tables of at most limit entries, for each version until one works.
func withSNMP(ctx context.Context, ip netip.Addr, port uint16, community string, limit int, use func(walker) error) error {
	var last error
	for _, v := range []gosnmp.SnmpVersion{gosnmp.Version2c, gosnmp.Version1} { // old printers know only version 1
		g := &gosnmp.GoSNMP{Context: ctx, Target: ip.String(), Port: port, Community: community, Version: v,
			Timeout: 2 * time.Second, Retries: 1, MaxOids: gosnmp.MaxOids, MaxRepetitions: 20}
		if last = g.Connect(); last != nil {
			return last
		}
		walk := func(oid string) ([]entry, error) {
			var out []entry
			add := func(p gosnmp.SnmpPDU) error {
				out = append(out, entry{strings.TrimPrefix(strings.TrimPrefix(p.Name, "."), oid+"."), p.Value})
				if len(out) == limit {
					return errEnough
				}
				return nil
			}
			var err error
			if v == gosnmp.Version1 {
				err = g.Walk(oid, add)
			} else {
				err = g.BulkWalk(oid, add)
			}
			if errors.Is(err, errEnough) {
				err = nil
			}
			return out, err
		}
		last = use(walk)
		g.Conn.Close()
		if last == nil || ctx.Err() != nil {
			return last
		}
	}
	return last
}

// parent is the column above a single value, because a walk needs one.
func parent(oid string) string { return strings.TrimSuffix(oid, ".0") }

func describeSNMP(walk walker, kind string) (details, error) {
	var d details
	first := func(oid string) (any, error) {
		e, err := walk(oid)
		if err != nil || len(e) == 0 {
			return nil, err
		}
		return e[0].value, nil
	}
	v, err := first(parent(oidDescription))
	if err != nil {
		return d, err
	}
	d.description = words(v)
	// From here on the device is known to answer. What it does not offer is left out.
	if v, _ = first(parent(oidName)); v != nil {
		d.name = words(v)
	}
	if v, _ = first(parent(oidUptime)); v != nil {
		d.uptime = time.Duration(number(v)) * 10 * time.Millisecond
	}
	if kind != "printer" {
		if v, _ = first(oidChassis); v != nil {
			d.serial = words(v)
		}
		if v, _ = first(oidChassisModel); v != nil {
			d.model = words(v)
		}
		return d, nil
	}
	if v, _ = first(oidPrinter); v != nil {
		d.serial = words(v)
	}
	if e, _ := walk(oidErrorState); len(e) > 0 {
		if bits, ok := e[0].value.([]byte); ok {
			d.errors = parseErrors(bits)
		}
		if names, _ := walk(oidDeviceName); len(names) > 0 {
			for _, n := range names {
				if n.index == e[0].index {
					d.model = words(n.value)
				}
			}
		}
	}
	levels, err := walk(oidSupplyLevel)
	if err != nil {
		return d, err
	}
	names, err := walk(oidSupplyName)
	if err != nil {
		return d, err
	}
	sizes, err := walk(oidSupplyMax)
	if err != nil {
		return d, err
	}
	d.supplies = parseSupplies(names, sizes, levels)
	return d, nil
}

func parseErrors(bits []byte) []string {
	out := []string{}
	for i, name := range printerErrors {
		if name != "" && i/8 < len(bits) && bits[i/8]&(0x80>>(i%8)) != 0 {
			out = append(out, name)
		}
	}
	return out
}

func parseSupplies(names, sizes, levels []entry) []supply {
	find := func(list []entry, index string) any {
		if i := slices.IndexFunc(list, func(e entry) bool { return e.index == index }); i >= 0 {
			return list[i].value
		}
		return nil
	}
	var out []supply
	for i, l := range levels {
		s := supply{Name: words(find(names, l.index))}
		if s.Name == "" {
			s.Name = "Supply " + strconv.Itoa(i+1)
		}
		// Negative numbers mean "unknown" and "some is left". For a waste container the standard
		// counts the space that is left, so a low number is bad there too.
		level, size := number(l.value), int64(-2)
		if v := find(sizes, l.index); v != nil {
			size = number(v)
		}
		if level == 0 || level > 0 && size > 0 {
			p := 0.0
			if level > 0 {
				p = min(100, math.Round(float64(level)/float64(size)*1000)/10)
			}
			s.Percent = &p
		}
		out = append(out, s)
	}
	return out
}

func number(v any) int64 {
	switch v.(type) {
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64:
		return gosnmp.ToBigInt(v).Int64()
	}
	return -2
}

// words makes one clean line of a device's text, short enough for the console.
func words(v any) string {
	raw, ok := v.([]byte)
	if !ok {
		return ""
	}
	s := strings.ToValidUTF8(string(raw), "?")
	s = strings.Join(strings.FieldsFunc(s, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }), " ")
	if r := []rune(s); len(r) > 90 {
		s = string(r[:90])
	}
	return s
}
