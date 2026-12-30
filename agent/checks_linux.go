package main

import (
	"os"
	"os/exec"
	"strings"
)

// On Linux only failed services and a pending restart are read.
func readSystemState() (systemState, error) {
	_, err := os.Stat("/run/reboot-required") // Debian and Ubuntu
	pending := err == nil
	s := systemState{RestartPending: &pending}
	out, err := exec.Command("systemctl", "list-units", "--type=service", "--state=failed", "--plain", "--no-legend", "--full").Output()
	if err != nil {
		return s, err
	}
	failed := []string{}
	for line := range strings.Lines(string(out)) {
		if f := strings.Fields(line); len(f) > 0 && len(failed) < 20 {
			failed = append(failed, shorten(strings.TrimSuffix(f[0], ".service"), 100))
		}
	}
	s.StoppedServices = &failed
	return s, nil
}

func readUpdates() (updateState, error) { return updateState{}, nil }
