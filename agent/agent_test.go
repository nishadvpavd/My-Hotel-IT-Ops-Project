package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testKey = "itops_abcdefghijklmnopqrstuvwxyz0123456789"

func TestCleanServer(t *testing.T) {
	for in, want := range map[string]string{
		"console.example.com":             "https://console.example.com",
		" https://console.example.com/x ": "https://console.example.com",
		"http://localhost:8080/":          "http://localhost:8080",
		"http://console.example.com":      "",
		"http://localhost.evil.com":       "",
		"https://user:pw@example.com":     "",
		"ftp://example.com":               "",
		"":                                "",
	} {
		got, err := cleanServer(in)
		if got != want || (err == nil) != (want != "") {
			t.Errorf("cleanServer(%q) = %q, %v", in, got, err)
		}
	}
}

func table(kind byte, body []byte, texts ...string) []byte {
	b := append([]byte{kind, byte(len(body) + 4), 0, 0}, body...)
	for _, s := range texts {
		b = append(append(b, s...), 0)
	}
	if len(texts) == 0 {
		b = append(b, 0)
	}
	return append(b, 0)
}

func TestSMBIOS(t *testing.T) {
	system := make([]byte, 23)
	system[0], system[1], system[3] = 1, 2, 3
	copy(system[4:20], "0123456789abcdef")
	module := make([]byte, 30)
	module[8], module[9] = 0x00, 0x20 // 8192 MB
	module[12], module[19], module[22] = 1, 2, 3
	big := make([]byte, 30)
	big[8], big[9], big[24], big[25] = 0xff, 0x7f, 0x00, 0x80 // 32768 MB in the extended field
	raw := append(table(1, system, "Dell Inc.", "OptiPlex 7010", " ABC1234 "), table(3, []byte{0, 0x8a, 0})...)
	raw = append(raw, table(17, module, "DIMM1", "Samsung", "M378")...)
	raw = append(raw, table(17, big)...)
	raw = append(raw, table(17, make([]byte, 30))...) // an empty slot
	raw = append(raw, table(127, nil)...)
	hw := parseSMBIOS(raw)
	if hw.manufacturer != "Dell Inc." || hw.model != "OptiPlex 7010" || hw.serial != "ABC1234" || !hw.laptop() || hw.uuid == "" {
		t.Errorf("got %+v", hw)
	}
	if len(hw.memoryModules) != 2 || hw.memoryModules[0] != (memoryModule{"DIMM1", 8 << 30, "Samsung", "M378"}) || hw.memoryModules[1].Bytes != 32<<30 {
		t.Errorf("memory modules %+v", hw.memoryModules)
	}
	for i := range raw { // a cut-off table must not crash the agent
		parseSMBIOS(raw[:i])
	}
}

func TestJunkIDs(t *testing.T) {
	for _, s := range []string{"", "0000", "To be filled by O.E.M.", "Default string", "System Serial Number", "123456789", "None", "FFFFFFFF"} {
		if real(s) != "" {
			t.Errorf("%q was taken for a real serial number", s)
		}
	}
	for _, s := range []string{"5CG1234XYZ", "VMware-56 4d 12", "0000-0012-3456"} {
		if real(s) != s {
			t.Errorf("%q was refused", s)
		}
	}
	if realUUID(make([]byte, 16)) != "" || realUUID([]byte("0123456789abcdef")) == "" {
		t.Error("realUUID")
	}
}

func TestDiskHealth(t *testing.T) {
	h, err := parseDiskHealth([]byte(`{"Disks":[
		{"Number":"0","Name":"SSD A","Serial":" S1 ","Size":500,"Media":4,"Health":0,"Wear":12,"Temperature":41,"Predict":false},
		{"Number":"1","Name":"HDD B","Serial":"S2","Size":900,"Media":3,"Health":0,"Wear":null,"Predict":true},
		{"Number":"2","Name":"HDD C","Serial":"S3","Size":900,"Media":3,"Health":1,"Wear":0,"Predict":false}],
		"Volumes":[{"Letter":"C","Disk":"0"},{"Letter":"D","Disk":"0"},{"Letter":"D","Disk":"1"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if h.Physical[0].Type != "SSD" || *h.Physical[0].WearUsed != 12 || h.Physical[2].WearUsed != nil {
		t.Errorf("got %+v", h.Physical)
	}
	got := withHealth([]disk{{Name: "C:"}, {Name: "D:"}, {Name: "E:"}}, h)
	if got[0].TemperatureC != 41 || got[1].WearPercent != 12 || got[2].TemperatureC != 0 {
		t.Errorf("temperature or wear is wrong: %+v", got)
	}
	var all []string
	for _, d := range got {
		all = append(all, d.Name+"="+d.Health)
	}
	if s := strings.Join(all, ","); s != "C:=Healthy,D:=Failure predicted,E:=,Disk 2 HDD C=Warning" {
		t.Error(s)
	}
}

func TestLoadIsAveraged(t *testing.T) {
	l := load{memTotal: 100, mem: []float64{10, 90}, cpu: []float64{0, 25}}
	var r readings
	l.into(&r)
	if r.Memory.UsedBytes != 50 || *r.CPUPercent != 12.5 {
		t.Errorf("got %+v %v", r.Memory, *r.CPUPercent)
	}
	for range 50 {
		l.mem = keep(l.mem, 1)
	}
	if len(l.mem) != samplesKept || average(l.mem) != 1 {
		t.Error("old samples were kept")
	}
}

func TestConfigFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	cfg, err := newConfig("console.example.com", " "+testKey+" ", "pos", strings.Repeat("AB:", 31)+"AB")
	if err != nil {
		t.Fatal(err)
	}
	cfg.UID, cfg.Community = "agent:x", "hotel-read"
	if err := saveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	if got, err := loadConfig(path); err != nil || got != cfg {
		t.Errorf("got %+v, %v", got, err)
	}
	for _, bad := range [][4]string{{"x.example", "wrong"}, {"x.example", testKey, "toaster"}, {"http://x.example", testKey}, {"http://192.168.1.20:8081", testKey}, {"x.example", testKey, "", "abcd"}} {
		if _, err := newConfig(bad[0], bad[1], bad[2], bad[3]); err == nil {
			t.Errorf("%v was accepted", bad)
		}
	}
}

func TestSendErrors(t *testing.T) {
	answer := func(w http.ResponseWriter, r *http.Request) {}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { answer(w, r) }))
	defer s.Close()
	cfg := config{Server: s.URL, Key: testKey}
	try := func(h http.HandlerFunc) (time.Duration, error) {
		answer = h
		return send(context.Background(), cfg, device{UID: "x"})
	}
	if _, err := try(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) }); !errors.Is(err, errKey) {
		t.Error(err)
	}
	if _, err := try(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("<html>hotel wifi</html>")) }); err == nil {
		t.Error("a page that is not the console was accepted")
	}
	redirected := false
	if _, err := try(func(w http.ResponseWriter, r *http.Request) {
		if redirected = r.URL.Path == "/elsewhere"; !redirected {
			http.Redirect(w, r, "/elsewhere", 307)
		}
	}); err == nil || redirected {
		t.Error("a redirect was followed with the key")
	}
	if wait, err := try(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"accepted":1,"nextReportSeconds":600}`))
	}); err != nil || wait != 10*time.Minute {
		t.Error(wait, err)
	}
	for in, want := range map[int]time.Duration{0: 5 * time.Minute, 1: time.Minute, 999999: time.Hour} {
		if clampInterval(in) != want {
			t.Errorf("clampInterval(%d) = %v", in, clampInterval(in))
		}
	}
	if retryDelay(1, false) != 30*time.Second || retryDelay(50, false) != 5*time.Minute {
		t.Error("retryDelay")
	}
}

// The agent reports what this computer is and, on shutdown, says so. A plain stop stays silent.
func TestRun(t *testing.T) {
	for _, end := range []event{evShutdown, evStop} {
		got := make(chan device, 10)
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var in report
			if err := json.NewDecoder(r.Body).Decode(&in); err != nil || r.Header.Get("Authorization") != "Bearer "+testKey || in.Source != "agent" {
				t.Errorf("bad report: %v", err)
			}
			got <- in.Devices[0]
			w.Write([]byte(`{"accepted":1,"nextReportSeconds":300}`))
		}))
		a, err := newAgent(config{Server: s.URL, Key: testKey, UID: "agent:test"})
		if err != nil {
			t.Fatal(err)
		}
		events, finished := make(chan event, 1), make(chan struct{})
		go func() { a.run(events); close(finished) }()
		select {
		case d := <-got:
			host, _ := os.Hostname()
			if d.Hostname != host || d.OS == "" || len(d.Readings.Disks) == 0 || d.Readings.Memory.UsedBytes == 0 || d.Readings.UptimeSeconds == 0 || d.Inventory["powerState"] != "running" {
				t.Errorf("incomplete report: %+v %+v", d, d.Readings)
			}
		case <-time.After(2 * time.Minute):
			t.Fatal("no report")
		}
		events <- end
		<-finished
		s.Close()
		close(got)
		last, ok := <-got
		if end == evStop && ok {
			t.Errorf("a stopped agent still sent %+v", last)
		}
		if end == evShutdown && (!ok || last.Inventory["powerState"] != "shutdown" || last.Readings != nil) {
			t.Errorf("shutdown was not reported: %+v", last)
		}
	}
}

// A console inside the hotel has a certificate that no authority signed. Only the confirmed one is accepted.
func TestLocalConsole(t *testing.T) {
	asked := 0
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked++
		w.Write([]byte(`{"accepted":1,"nextReportSeconds":300}`))
	}))
	defer s.Close()
	s.Config.ErrorLog = log.New(io.Discard, "", 0)
	try := func(print string) error {
		_, err := send(context.Background(), config{Server: s.URL, Key: testKey, Fingerprint: print}, device{UID: "x"})
		return err
	}
	if err := try(""); err == nil || asked != 0 {
		t.Error("an unknown certificate was accepted")
	}
	if err := try(strings.Repeat("ab", 32)); !errors.Is(err, errCertificate) || asked != 0 {
		t.Error("another certificate was accepted:", err)
	}
	print := unknownCertificate(s.URL)
	if print != fingerprint(s.Certificate()) {
		t.Errorf("got fingerprint %q", print)
	}
	if err := try(print); err != nil || asked != 1 {
		t.Error(err)
	}
	if unknownCertificate("https://203.0.113.5") != "" || unknownCertificate("https://console.example.com") != "" {
		t.Error("an unknown certificate was offered for an address on the internet")
	}
}

func TestSystemState(t *testing.T) {
	read := func(raw string) string {
		s, err := parseSystemState([]byte(raw))
		if err != nil {
			t.Fatal(err)
		}
		out, _ := json.Marshal(s)
		return string(out)
	}
	for in, want := range map[string]string{
		// Nothing could be read: nothing is claimed.
		`{"Center":{"Antivirus":[],"Firewall":[]},"Defender":null,"Firewall":null,"Stopped":null}`: `{}`,
		// A PC with another antivirus and firewall. Defender and the Windows firewall are off, as they should be.
		`{"Center":{"Antivirus":[{"Name":"Windows Defender","State":393472},{"Name":"Other AV","State":266240}],"Firewall":[{"Name":"Other FW","State":266240}]},"Defender":{"On":false},"Firewall":[{"Name":"Public","On":false}]}`: `{"antivirus":{"name":"Other AV","enabled":true,"upToDate":true},"firewallOff":[]}`,
		`{"Center":{"Antivirus":[{"Name":"Windows Defender","State":397584}]}}`: `{"antivirus":{"name":"Windows Defender","enabled":true,"upToDate":false}}`,
		// Servers
		`{"Defender":{"On":false}}`:                                                                                      `{"antivirus":{"name":"Microsoft Defender","enabled":false}}`,
		`{"Defender":{"On":true,"SignatureAge":30}}`:                                                                     `{"antivirus":{"name":"Microsoft Defender","enabled":true,"upToDate":false}}`,
		`{"Defender":{"On":false},"OtherAntivirus":"Other AV"}`:                                                          `{"antivirus":{"name":"Other AV","enabled":true}}`,
		`{"Defender":{"On":false,"Passive":true}}`:                                                                       `{}`,
		`{"Firewall":[{"Name":"Domain","On":true},{"Name":"Public","On":false}],"FirewallService":true}`:                 `{"firewallOff":["Public"]}`,
		`{"Firewall":[{"Name":"Domain","On":true}],"FirewallService":false}`:                                             `{"firewallOff":["Domain"]}`,
		`{"RestartPending":true,"UnexpectedRestarts":2,"DiskErrors":0,"UptimeMinutes":5,"Stopped":[{"Name":"Spooler"}]}`: `{"restartPending":true,"unexpectedRestarts7d":2,"diskErrors24h":0}`,
		`{"UptimeMinutes":50,"Stopped":[{"Name":"Spooler","Title":"Print Spooler"},{"Name":"edgeupdate"},{"Name":"a","Trigger":true},{"Name":"b","Delayed":true},{"Name":"c","Delayed":true,"Exit":1067}]}`: `{"stoppedServices":["Print Spooler","c"]}`,
	} {
		if got := read(in); got != want {
			t.Errorf("%s\n gave %s\n want %s", in, got, want)
		}
	}
	if u, err := parseUpdates([]byte(`{"Missing":0,"OldestDays":null,"CheckDays":3}`)); err != nil || *u.Missing != 0 || u.OldestDays != nil || *u.CheckDays != 3 {
		t.Errorf("updates: %+v %v", u, err)
	}
}

func TestTidy(t *testing.T) {
	got := tidy([]software{{"b", "2", ""}, {" a ", "1", "Maker"}, {"a", "1", "Maker"}, {"", "1", "x"}, {strings.Repeat("é", 300), "", ""}})
	if len(got) != 3 || got[0] != (software{"a", "1", "Maker"}) || len([]rune(got[2].Name)) != 250 {
		t.Errorf("got %+v", got)
	}
	if (softwareLists{programs: got}).sum() == (softwareLists{services: got}).sum() {
		t.Error("the checksum does not tell programs from services")
	}
}
