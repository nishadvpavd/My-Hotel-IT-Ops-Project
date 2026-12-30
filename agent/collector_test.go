package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gosnmp/gosnmp"
)

func TestDeviceList(t *testing.T) {
	list, err := parseList([]byte("\xef\xbb\xbfid,name,type,ip\r\nABC,Lobby printer,Printer,10.1.1.5\r\n,Core switch,switch,10.1.1.2\r\n,,,\r\n"))
	if err != nil || len(list) != 2 || list[0].UID != "asset:abc" || list[0].Kind != "printer" || list[1].UID != "check:core switch" {
		t.Errorf("%+v %v", list, err)
	}
	// As saved by Excel on a PC set to a country that uses semicolons, in the old character set.
	list, err = parseList([]byte("Name;Type;IP;Port\r\nCaf\xe9 camera;camera;10.1.1.9;8554\r\n"))
	if err != nil || list[0].Name != "Café camera" || list[0].Port != 8554 {
		t.Errorf("%+v %v", list, err)
	}
	for in, want := range map[string]string{
		"": "empty", "name,ip\na,1.1.1.1": `"type" is missing`, "name,type,ip\n": "no devices",
		"name,type,ip\na,toaster,10.0.0.1": "line 2", "name,type,ip\na,tv,10.0.0.1\na,tv,10.0.0.2": "same device as line 2",
		"name,type,ip\na,tv,fe80::1": "IPv4", "name,type,ip\na,tv,224.0.0.1": "IPv4", "name,type,ip\na,tv,hotel.example": "IPv4", "name,type,ip,port\na,tv,10.0.0.1,99999": "port",
		"name,type,ip" + strings.Repeat("\nx,tv,10.0.0.1", 30): "and 19 more",
	} {
		if _, err := parseList([]byte(in)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%.40q: %v", in, err)
		}
	}
	big := "name,type,ip"
	for i := range maxTargets + 1 {
		big += "\nd" + strconv.Itoa(i) + ",tv,10.0.0.1"
	}
	if _, err := parseList([]byte(big)); err == nil {
		t.Error("a list that takes too long was accepted")
	}
}

func TestWatchedList(t *testing.T) {
	w := watchedList{path: filepath.Join(t.TempDir(), "devices.csv")}
	step := func(content string, devices int, changed, fails bool) {
		t.Helper()
		if content != "" {
			os.WriteFile(w.path, []byte(content), 0o600)
		}
		list, c, err := w.read()
		if len(list) != devices || c != changed || (err != nil) != fails {
			t.Errorf("got %d devices, changed %v, %v", len(list), c, err)
		}
	}
	step("", 0, false, false)
	step("name,type,ip\na,tv,10.0.0.1", 1, true, false)
	step("", 1, false, false)
	step("damaged", 1, false, true) // the last good list stays in use, and the log gets one line
	step("", 1, false, false)
	step("name,type,ip\na,tv,10.0.0.1\nb,tv,10.0.0.2", 2, true, false)
	os.Remove(w.path)
	step("", 0, true, false)
}

func TestObserve(t *testing.T) {
	now := time.Now()
	see := func(w *watched, checks string) string {
		out := ""
		for _, c := range checks {
			now = now.Add(checkEvery)
			w.changed = false
			w.observe(c == '1', time.Millisecond, now)
			state := "?"
			if w.known {
				state = map[bool]string{true: "u", false: "d"}[w.up]
			}
			if w.changed {
				state = strings.ToUpper(state)
			}
			out += state
		}
		return out
	}
	for checks, want := range map[string]string{
		"1": "U", "000": "??D", // known after one answer, or after three without
		"1001001":   "Uuuuuuu",  // lost checks here and there are no drop
		"10001011":  "UuuDdddU", // one answer is not back yet
		"100011000": "UuuDdUuuD",
	} {
		if got := see(&watched{}, checks); got != want {
			t.Errorf("%s: got %s, want %s", checks, got, want)
		}
	}
	w := &watched{}
	see(w, strings.Repeat("1", 9)+"0")
	if w.loss() != 10 {
		t.Errorf("loss %v", w.loss())
	}
	see(w, strings.Repeat("11110", 4))
	if w.loss() != 20 {
		t.Errorf("loss %v", w.loss())
	}
	see(w, "00011")
	if w.loss() != 0 || len(w.drops) != 1 { // the outage itself is not counted as loss afterwards
		t.Errorf("loss %v, drops %v", w.loss(), w.drops)
	}
	see(w, strings.Repeat("1", 130))
	if len(w.drops) != 0 {
		t.Error("a drop is counted for longer than an hour")
	}
}

// A stand-in console that keeps what the collector sent.
type standIn struct {
	*httptest.Server
	reports []report
	status  int
}

func newStandIn(t *testing.T) *standIn {
	s := &standIn{status: 200}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.status != 200 {
			w.WriteHeader(s.status)
			return
		}
		var in report
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			t.Error(err)
		}
		s.reports = append(s.reports, in)
		json.NewEncoder(w).Encode(map[string]int{"accepted": len(in.Devices), "nextReportSeconds": 300})
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *standIn) take() (out []string) {
	for _, r := range s.reports {
		for _, d := range r.Devices {
			out = append(out, d.Hostname+map[bool]string{true: " up", false: " down"}[d.Reachable])
		}
	}
	s.reports = nil
	slices.Sort(out)
	return
}

func TestCollector(t *testing.T) {
	s := newStandIn(t)
	c := newCollector(config{Server: s.URL, Key: testKey}, "serial:PC1")
	down, network := map[string]bool{}, true
	c.probe = func(_ context.Context, t target) (time.Duration, bool) {
		return 3 * time.Millisecond, network && !down[t.Name]
	}
	c.details = func(context.Context, target) (details, error) { return details{}, context.DeadlineExceeded }
	c.console = func() bool { return network }
	list := func(names ...string) (out []target) {
		for i, n := range names {
			out = append(out, target{UID: "check:" + n, Name: n, Kind: "camera", IP: netip.AddrFrom4([4]byte{10, 0, 0, byte(i + 1)})})
		}
		return
	}
	rounds := func(n int, want ...string) {
		t.Helper()
		for range n {
			c.step(context.Background())
		}
		if got := s.take(); !slices.Equal(got, want) {
			t.Errorf("sent %v, want %v", got, want)
		}
	}
	c.use(list("a", "b"))
	rounds(1, "a up", "b up")
	rounds(5)
	down["b"] = true
	rounds(2)
	rounds(1, "b down") // sent at once, without the others
	rounds(3)
	c.due = time.Time{}
	rounds(1, "a up", "b down") // a due report has every device
	down["b"] = false
	rounds(2, "b up")
	if c.devices[1].device("x").Readings.DropsLastHour == nil || len(c.devices[1].drops) != 1 {
		t.Error("the drop was not counted")
	}

	network = false // this computer lost its own network: that says nothing about the devices
	rounds(6)
	network = true
	rounds(3)

	c.lastRound = time.Now().Add(-time.Hour) // it slept, and the first check would come too early
	c.devices[0].misses = 2
	down["a"] = true
	rounds(3)
	rounds(1, "a down")
	down["a"] = false
	rounds(2, "a up")

	s.status = 500
	down["a"] = true
	rounds(4)
	if c.failures == 0 {
		t.Error("the failure was not noticed")
	}
	s.status, c.due = 200, time.Time{}
	rounds(1, "a down", "b up") // nothing that happened in between is lost

	c.use(list("a", "b", "c"))
	if len(c.devices[0].drops) != 2 || c.devices[2].known {
		t.Error("a new list forgot what was known")
	}
	rounds(1, "a down", "b up", "c up")
}

func TestReportFields(t *testing.T) {
	p := 7.0
	w := &watched{target: target{UID: "asset:1", Name: "Lobby", Kind: "printer", IP: netip.MustParseAddr("10.0.0.9")}, known: true, up: true, latency: 1540 * time.Microsecond,
		details: details{supplies: []supply{{"Black", &p}, {"Waste", nil}}, errors: []string{}, serial: "S1"}}
	raw, _ := json.Marshal(w.device("serial:PC1"))
	if want := `{"uid":"asset:1","kind":"printer","hostname":"Lobby","ip":"10.0.0.9","serial":"S1","reachable":true,"inventory":{"collector":"serial:PC1"},"readings":{"supplies":[{"name":"Black","percent":7},{"name":"Waste"}],"printerErrors":[],"latencyMs":1.5,"lossPercent":0,"dropsLastHour":0}}`; string(raw) != want {
		t.Errorf("got  %s\nwant %s", raw, want)
	}
	w.up = false
	raw, _ = json.Marshal(w.device("serial:PC1"))
	if strings.Contains(string(raw), "supplies") || !strings.Contains(string(raw), `"reachable":false`) {
		t.Errorf("got %s", raw)
	}
	// The report on this computer itself has none of the new fields.
	raw, _ = json.Marshal(device{UID: "x", Readings: &readings{}})
	if string(raw) != `{"uid":"x","reachable":false,"readings":{}}` {
		t.Errorf("got %s", raw)
	}
}

// A small SNMP device. It answers "get next" and "get bulk" from a sorted table.
func fakeSNMP(t *testing.T, version gosnmp.SnmpVersion, community string, table []gosnmp.SnmpPDU) uint16 {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	numbers := func(oid string) (out []int) {
		for _, p := range strings.Split(strings.Trim(oid, "."), ".") {
			n, _ := strconv.Atoi(p)
			out = append(out, n)
		}
		return
	}
	next := func(oid string) (gosnmp.SnmpPDU, bool) {
		for _, p := range table {
			if slices.Compare(numbers(p.Name), numbers(oid)) > 0 {
				return p, true
			}
		}
		return gosnmp.SnmpPDU{}, false
	}
	go func() {
		buf := make([]byte, 65536)
		for {
			n, from, err := c.ReadFromUDP(buf)
			if err != nil {
				return
			}
			in, err := (&gosnmp.GoSNMP{}).SnmpDecodePacket(buf[:n])
			if err != nil || in.Version != version || in.Community != community {
				continue
			}
			out := gosnmp.SnmpPacket{Version: in.Version, Community: in.Community, PDUType: gosnmp.GetResponse, RequestID: in.RequestID}
			times := 1
			if in.PDUType == gosnmp.GetBulkRequest {
				times = int(in.MaxRepetitions)
			} else if in.PDUType != gosnmp.GetNextRequest {
				t.Errorf("the collector sent %v", in.PDUType)
			}
			at := in.Variables[0].Name
			for range times {
				p, ok := next(at)
				if !ok {
					if version == gosnmp.Version1 {
						out.Error, out.ErrorIndex, out.Variables = gosnmp.NoSuchName, 1, in.Variables
					} else {
						out.Variables = append(out.Variables, gosnmp.SnmpPDU{Name: at, Type: gosnmp.EndOfMibView})
					}
					break
				}
				out.Variables = append(out.Variables, p)
				at = p.Name
			}
			raw, err := out.MarshalMsg()
			if err != nil {
				t.Error(err)
				return
			}
			c.WriteToUDP(raw, from)
		}
	}()
	return uint16(c.LocalAddr().(*net.UDPAddr).Port)
}

func TestSNMP(t *testing.T) {
	t.Parallel()
	text := func(oid, s string) gosnmp.SnmpPDU {
		return gosnmp.SnmpPDU{Name: "." + oid, Type: gosnmp.OctetString, Value: s}
	}
	count := func(oid string, n int) gosnmp.SnmpPDU {
		return gosnmp.SnmpPDU{Name: "." + oid, Type: gosnmp.Integer, Value: n}
	}
	table := []gosnmp.SnmpPDU{
		text("1.3.6.1.2.1.1.1.0", "Example\r\nPrinter \x00 OS 1"), {Name: ".1.3.6.1.2.1.1.3.0", Type: gosnmp.TimeTicks, Value: uint32(360000)}, text("1.3.6.1.2.1.1.5.0", "prn-lobby"),
		text("1.3.6.1.2.1.25.3.2.1.3.1", "Example P-100"), text("1.3.6.1.2.1.25.3.2.1.3.2", "network card"),
		text("1.3.6.1.2.1.25.3.5.1.2.1", "\x25\x00"), // low toner, jammed and service requested
		text("1.3.6.1.2.1.43.5.1.1.17.1", "PRN-77"),
		text("1.3.6.1.2.1.43.11.1.1.6.1.1", "Black Toner"), text("1.3.6.1.2.1.43.11.1.1.6.1.2", "Cyan Toner"), text("1.3.6.1.2.1.43.11.1.1.6.1.3", "Waste Box"), text("1.3.6.1.2.1.43.11.1.1.6.1.10", "Drum"),
		count("1.3.6.1.2.1.43.11.1.1.8.1.1", 3000), count("1.3.6.1.2.1.43.11.1.1.8.1.2", 100), count("1.3.6.1.2.1.43.11.1.1.8.1.3", -2), count("1.3.6.1.2.1.43.11.1.1.8.1.10", -2),
		count("1.3.6.1.2.1.43.11.1.1.9.1.1", 250), count("1.3.6.1.2.1.43.11.1.1.9.1.2", 0), count("1.3.6.1.2.1.43.11.1.1.9.1.3", -3), count("1.3.6.1.2.1.43.11.1.1.9.1.10", 40),
	}
	local := netip.MustParseAddr("127.0.0.1")
	for _, v := range []gosnmp.SnmpVersion{gosnmp.Version2c, gosnmp.Version1} {
		d, err := readSNMP(context.Background(), local, fakeSNMP(t, v, "hotel-read", table), "hotel-read", "printer")
		if err != nil {
			t.Fatal(v, err)
		}
		b, c := 8.3, 0.0
		want := details{name: "prn-lobby", description: "Example Printer OS 1", serial: "PRN-77", model: "Example P-100", uptime: time.Hour,
			supplies: []supply{{"Black Toner", &b}, {"Cyan Toner", &c}, {"Waste Box", nil}, {"Drum", nil}}, errors: []string{"lowToner", "jammed", "serviceRequested"}}
		if !reflect.DeepEqual(d, want) {
			t.Errorf("%v got  %+v\nwant %+v", v, d, want)
		}
	}
	if _, err := readSNMP(context.Background(), local, fakeSNMP(t, gosnmp.Version2c, "other", table), "public", "printer"); err == nil {
		t.Error("a printer with another community was read")
	}
}

func TestProbe(t *testing.T) {
	t.Parallel()
	local := target{Name: "x", Kind: "other", IP: netip.MustParseAddr("127.0.0.1")}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	if _, ok := knock(context.Background(), local.IP, port); !ok {
		t.Error("an open port is no answer")
	}
	l.Close()
	if _, ok := knock(context.Background(), local.IP, port); !ok {
		t.Error("a refused connection is no answer")
	}
	if _, ok := probe(context.Background(), local); !ok {
		t.Error("this computer does not answer")
	}
	if _, err := ping(local.IP, time.Second); err != nil && !os.IsPermission(err) {
		t.Error("ping:", err)
	}
	// An address that the standards keep for examples, so nothing answers there.
	start := time.Now()
	if _, ok := probe(context.Background(), target{Kind: "other", IP: netip.MustParseAddr("192.0.2.1")}); ok {
		t.Log("something answers for every address in this network")
	}
	if time.Since(start) > pingWait+portWait+time.Second {
		t.Error("a check takes too long:", time.Since(start))
	}
}

func TestCheckNow(t *testing.T) {
	var out bytes.Buffer
	checkNow(&out, []target{{UID: "a", Name: "This PC", Kind: "computer", IP: netip.MustParseAddr("127.0.0.1")}}, "secret-word")
	if !strings.Contains(out.String(), "1 of 1 devices answer") || strings.Contains(out.String(), "secret-word") {
		t.Error(out.String())
	}
}
