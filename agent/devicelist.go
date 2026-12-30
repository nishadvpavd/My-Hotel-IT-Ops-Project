package main

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// The list of devices that this computer checks for the others that cannot run an agent.
// It is a table with the columns id, name, type, ip and port. The console makes one from its asset
// records, and it can be edited in Excel. id and port may be left out.
// A line with the type "network" and an address such as 10.1.10.0/24 is a network to watch for unknown
// devices. Nothing is watched that is not in the list, so guest networks stay out of it.

const (
	listName    = "devices.csv"
	maxTargets  = 1000 // so that a round of checks ends in time even when nothing answers
	maxListSize = 1 << 20
)

var targetKinds = []string{"computer", "laptop", "server", "printer", "switch", "firewall", "access-point", "phone", "ups", "camera", "tv", "pos", "other"}

type target struct {
	UID, Name, Kind string
	IP              netip.Addr
	Port            int          // an extra TCP port to try when the device does not answer a ping
	Net             netip.Prefix // only for a network
}

func listPath() string { return filepath.Join(configDir(), listName) }

func parseList(raw []byte) ([]target, error) {
	raw = bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))
	if !utf8.Valid(raw) { // Excel saves "CSV" in the old Windows character set
		wide := make([]rune, len(raw))
		for i, b := range raw {
			wide[i] = rune(b)
		}
		raw = []byte(string(wide))
	}
	head, _, _ := strings.Cut(string(raw), "\n")
	r := csv.NewReader(bytes.NewReader(raw))
	for _, comma := range ";\t" { // Excel uses the separator of the country that Windows is set to
		if strings.ContainsRune(head, comma) {
			r.Comma = comma
		}
	}
	r.FieldsPerRecord, r.TrimLeadingSpace = -1, true
	rows, err := r.ReadAll()
	if err != nil {
		return nil, fmt.Errorf("the device list is not a CSV table: %w", err)
	}
	if len(rows) == 0 {
		return nil, errors.New("the device list is empty")
	}
	column := map[string]int{}
	for i, name := range rows[0] {
		column[strings.ToLower(strings.TrimSpace(name))] = i
	}
	for _, need := range []string{"name", "type", "ip"} {
		if _, ok := column[need]; !ok {
			return nil, fmt.Errorf("the first line of the device list must name the columns: id, name, type, ip, port. %q is missing", need)
		}
	}
	var out []target
	var wrong []error
	seen, networks := map[string]int{}, 0
	for i, row := range rows[1:] {
		get := func(name string) string {
			if at, ok := column[name]; ok && at < len(row) {
				return strings.TrimSpace(row[at])
			}
			return ""
		}
		line := i + 2
		bad := func(format string, args ...any) {
			wrong = append(wrong, fmt.Errorf("line %d: %s", line, fmt.Sprintf(format, args...)))
		}
		if strings.Join(row, "") == "" {
			continue
		}
		t := target{Name: get("name"), Kind: strings.ToLower(get("type")), UID: "asset:" + strings.ToLower(get("id"))}
		if t.UID == "asset:" {
			t.UID = "check:" + strings.ToLower(t.Name)
		}
		if t.Name == "" || utf8.RuneCountInString(t.Name) > 90 {
			bad("give a name of at most 90 characters")
			continue
		}
		if len(t.UID) > 200 {
			bad("the id is too long")
			continue
		}
		if t.Kind == "network" {
			if t.Net, err = netip.ParsePrefix(get("ip")); err != nil || !t.Net.Addr().Is4() || t.Net.Bits() < 16 || t.Net.Bits() > 30 {
				bad("%q is not a network from /16 to /30, such as 10.1.10.0/24", get("ip"))
				continue
			}
			t.Net = t.Net.Masked()
			t.UID = "network:" + t.Net.String()
			if first, again := seen[t.UID]; again {
				bad("the same network as line %d", first)
				continue
			}
			seen[t.UID] = line
			networks++
			out = append(out, t)
			continue
		}
		if !slices.Contains(targetKinds, t.Kind) {
			bad("%q is not a type. Use one of: %s", t.Kind, strings.Join(append(targetKinds, "network"), ", "))
			continue
		}
		if t.IP, err = netip.ParseAddr(get("ip")); err != nil || !t.IP.Is4() || t.IP.IsUnspecified() || t.IP.IsMulticast() || t.IP == netip.AddrFrom4([4]byte{255, 255, 255, 255}) {
			bad("%q is not an IPv4 address of a device", get("ip"))
			continue
		}
		if p := get("port"); p != "" {
			if t.Port, err = strconv.Atoi(p); err != nil || t.Port < 1 || t.Port > 65535 {
				bad("%q is not a port", p)
				continue
			}
		}
		if first, again := seen[t.UID]; again {
			bad("the same device as line %d. Give each device its own name", first)
			continue
		}
		seen[t.UID] = line
		out = append(out, t)
	}
	if len(wrong) > 0 {
		more := ""
		if len(wrong) > 10 {
			more = fmt.Sprintf("\nand %d more", len(wrong)-10)
			wrong = wrong[:10]
		}
		return nil, fmt.Errorf("the device list has mistakes:\n%w%s", errors.Join(wrong...), more)
	}
	if len(out) == 0 {
		return nil, errors.New("the device list has no devices")
	}
	if n := len(out) - networks; n > maxTargets || networks > 64 {
		return nil, fmt.Errorf("the device list has %d devices and %d networks. One computer can check %d and 64, so split the list over more computers", n, networks, maxTargets)
	}
	return out, nil
}

func countList(list []target) string {
	networks := 0
	for _, t := range list {
		if t.Kind == "network" {
			networks++
		}
	}
	s := fmt.Sprintf("%d devices", len(list)-networks)
	if networks > 0 {
		s += fmt.Sprintf(" and %d networks", networks)
	}
	return s
}

func readList(path string) ([]target, []byte, error) {
	if s, err := os.Stat(path); err != nil {
		return nil, nil, err
	} else if s.Size() > maxListSize {
		return nil, nil, errors.New("the device list is too large")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	list, err := parseList(raw)
	return list, raw, err
}

// saveList puts a checked list where the service finds it. The service notices the change by itself.
func saveList(raw []byte) error { return writeProtected(listPath(), raw) }

// watchedList reads the installed list again when the file changes.
type watchedList struct {
	path    string
	changed time.Time
	size    int64
	list    []target
	lastErr string
}

// read returns the current list, whether it changed, and an error only when it is new.
func (w *watchedList) read() (list []target, changed bool, err error) {
	s, err := os.Stat(w.path)
	if errors.Is(err, os.ErrNotExist) {
		changed = w.list != nil
		*w = watchedList{path: w.path}
		return nil, changed, nil
	}
	if err == nil {
		if s.ModTime().Equal(w.changed) && s.Size() == w.size {
			return w.list, false, nil
		}
		var fresh []target
		if fresh, _, err = readList(w.path); err == nil {
			w.list, w.changed, w.size, w.lastErr = fresh, s.ModTime(), s.Size(), ""
			return fresh, true, nil
		}
	}
	if err.Error() == w.lastErr {
		err = nil
	} else {
		w.lastErr = err.Error()
	}
	return w.list, false, err // a damaged new list does not stop the checks of the last good one
}
