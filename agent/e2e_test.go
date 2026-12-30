//go:build e2e

package main

import (
	"encoding/json"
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
func TestE2EInstall(t *testing.T) {
	name := "itops-agent"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	exe := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("go", "build", "-o", exe, ".").CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, out)
	}
	got := make(chan device, 100)
	refuse := false
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if refuse {
			w.WriteHeader(401)
			return
		}
		var in report
		json.NewDecoder(r.Body).Decode(&in)
		got <- in.Devices[0]
		w.Write([]byte(`{"accepted":1,"nextReportSeconds":60}`))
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

	for range 2 { // the second time replaces the first
		if _, err := run("install", "--server", s.URL, "--key", testKey, "--fingerprint", fingerprint(s.Certificate())); err != nil {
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
		case <-time.After(3 * time.Minute):
			t.Fatal("the service did not report")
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
	if raw, _ := os.ReadFile(configPath()); runtime.GOOS == "windows" && strings.Contains(string(raw), "itops_") {
		t.Error("the key is stored as plain text")
	}
	if out, err := run("status"); err != nil || strings.Contains(out, testKey) || !strings.Contains(out, "itops_") {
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
