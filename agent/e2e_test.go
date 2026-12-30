//go:build e2e

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Installs the real program as a real service against a stand-in console, and removes it again.
// Run it only on a machine that may be changed: go test -tags e2e -run E2E . (as administrator or root)
const serviceTitle = "Hotel IT Operations agent"

// ownNetwork is the /24 around the router of this machine, as far as the neighbour table knows it.
func ownNetwork(t *testing.T) string {
	list, err := neighbours()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("neighbours: %v", list)
	for _, n := range list {
		if realMAC(n.MAC) && n.IP.IsPrivate() {
			p, _ := n.IP.Prefix(24)
			return p.String()
		}
	}
	t.Fatal("this machine has no neighbour, so the test cannot run here")
	return ""
}

func TestE2EInstall(t *testing.T) {
	name := "itops-agent"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	exe := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("go", "build", "-o", exe, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	got, checked := make(chan device, 100), make(chan report, 100)
	looked := make(chan seen, 100)
	refuse := false
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if refuse {
			w.WriteHeader(401)
			return
		}
		var in report
		json.NewDecoder(r.Body).Decode(&in)
		if in.Seen != nil {
			looked <- *in.Seen
		} else if in.Source == "collector" {
			checked <- in
		} else {
			got <- in.Devices[0]
		}
		fmt.Fprintf(w, `{"accepted":%d,"nextReportSeconds":60}`, len(in.Devices))
	}))
	defer s.Close()
	run := func(args ...string) (string, error) {
		out, err := exec.Command(exe, args...).CombinedOutput()
		t.Logf("%s: %s", args[0], out)
		return string(out), err
	}

	refuse = true
	if out, err := run("install", "--server", s.URL, "--key", testKey, "--fingerprint", fingerprint(s.Certificate())); err == nil || !strings.Contains(out, "refused the agent key") {
		t.Fatal("a refused key was installed")
	}
	if _, err := os.Stat(configPath()); err == nil {
		t.Fatal("a refused key was saved")
	}
	refuse = false

	list := filepath.Join(t.TempDir(), "itops-devices.csv")
	os.WriteFile(list, []byte("name,type,ip\nThis computer,computer,127.0.0.1\nNobody,camera,192.0.2.1\nOwn network,network,"+ownNetwork(t)+"\n"), 0o600)
	if out, err := run("check", list); err != nil || !strings.Contains(out, "This computer") {
		t.Error("check", err)
	}

	for i := range 2 { // the second time replaces the first, and keeps the device list
		args := []string{"install", "--server", s.URL, "--key", testKey, "--fingerprint", fingerprint(s.Certificate())}
		if i == 0 {
			args = append(args, "--devices", list, "--snmp-community", "hotel-read")
		}
		for len(checked) > 0 {
			<-checked
		}
		if _, err := run(args...); err != nil {
			t.Fatal(err)
		}
		check := <-got
		select {
		case d := <-got:
			raw, _ := json.MarshalIndent(d, "", "  ")
			t.Logf("the service sent %s", raw)
			if d.UID != check.UID || d.Readings == nil || len(d.Readings.Disks) == 0 {
				t.Error("the service's report is not like the installer's")
			}
			if runtime.GOOS == "windows" && (d.Inventory["physicalDisks"] == nil || d.Readings.Disks[0].Health == "") {
				t.Error("no disk health")
			}
			// Everything Windows Server can tell must have been read. Missing updates depend on the machine's update service.
			if s := d.Readings.System; runtime.GOOS == "windows" && (s == nil || s.FirewallOff == nil || s.RestartPending == nil || s.UnexpectedRestarts7 == nil || s.DiskErrors24 == nil || s.HardwareErrors24 == nil) {
				t.Error("the system's condition is incomplete")
			}
			if runtime.GOOS == "windows" {
				if len(d.Programs) < 5 || len(d.Services) < 50 {
					t.Errorf("only %d programs and %d services were found", len(d.Programs), len(d.Services))
				}
				for _, s := range d.Services {
					if strings.Contains(s.Name, serviceTitle) {
						t.Error("the agent reported itself as a service")
					}
				}
			}
		case <-time.After(3 * time.Minute):
			t.Fatal("the service did not report")
		}
		select {
		case r := <-checked:
			raw, _ := json.Marshal(r)
			t.Logf("the service sent %s", raw)
			if d := r.Devices[0]; d.UID != "check:this computer" || !d.Reachable || d.Inventory["collector"] != check.UID {
				t.Error("the device list was not checked correctly")
			}
		case <-time.After(time.Minute):
			t.Fatal("no report on the device list")
		}
		select {
		case s := <-looked: // at least the router is there
			raw, _ := json.Marshal(s)
			t.Logf("the service saw %s", raw)
			if len(s.Networks) != 1 || s.Networks[0].Found == 0 || s.Networks[0].Found != len(s.Devices) {
				t.Error("nothing was found in the network of this computer")
			}
		case <-time.After(3 * time.Minute):
			t.Fatal("no report on the network")
		}
	}

	if runtime.GOOS == "windows" {
		out, err := exec.Command("icacls", configPath()).CombinedOutput()
		t.Logf("%s", out)
		if err != nil || strings.Contains(string(out), "Users") || strings.Contains(string(out), "Everyone") {
			t.Error("other users can read the settings")
		}
	} else if i, err := os.Stat(configPath()); err != nil || i.Mode().Perm() != 0o600 {
		t.Error("other users can read the settings", err)
	}
	if raw, _ := os.ReadFile(configPath()); runtime.GOOS == "windows" && (strings.Contains(string(raw), "itops_") || strings.Contains(string(raw), "hotel-read")) {
		t.Error("the key is stored as plain text")
	}
	if out, err := run("status"); err != nil || strings.Contains(out, testKey) || strings.Contains(out, "hotel-read") || !strings.Contains(out, "itops_") {
		t.Error("status", err)
	}
	if _, err := run("uninstall"); err != nil {
		t.Error(err)
	}
	if _, err := os.Stat(configPath()); err == nil {
		t.Error("the settings were left behind")
	}
	if out, err := run("uninstall"); err == nil || !strings.Contains(out, "not installed") {
		t.Error("a second uninstall should say that nothing is installed")
	}
}
