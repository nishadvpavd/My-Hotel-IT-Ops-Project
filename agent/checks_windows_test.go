package main

import (
	"encoding/json"
	"testing"
	"time"
)

// The parser is tested elsewhere with made-up answers. This asks the real Windows.
func TestWindowsAnswers(t *testing.T) {
	raw, err := powershell(systemQuery, 90*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s", raw)
	var in map[string]json.RawMessage
	if err := json.Unmarshal(raw, &in); err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{"Firewall", "FirewallService", "RestartPending", "Stopped", "UnexpectedRestarts", "DiskErrors", "HardwareErrors"} {
		if v := string(in[part]); v == "" || v == "null" {
			t.Errorf("%s could not be read", part)
		}
	}
	var stopped []stoppedService
	if err := json.Unmarshal(in["Stopped"], &stopped); err != nil {
		t.Error(err)
	}
	t.Logf("of %d stopped services these count: %q", len(stopped), reallyStopped(stopped))

	raw, err = powershell(updatesQuery, 110*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s", raw)
	if _, err := parseUpdates(raw); err != nil {
		t.Log(err) // this machine may have its update service switched off
	}
}
