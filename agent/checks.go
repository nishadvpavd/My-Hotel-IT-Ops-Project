package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"sync"
	"time"
)

// systemState is what the operating system says about its own protection and faults.
// A field that is left out is not known, which is never reported as good or bad.
type systemState struct {
	Antivirus           *antivirus `json:"antivirus,omitempty"`
	FirewallOff         *[]string  `json:"firewallOff,omitempty"` // names of the network types without a firewall
	MissingUpdates      *int       `json:"missingUpdates,omitempty"`
	MissingUpdateDays   *int       `json:"missingUpdateDays,omitempty"` // since the oldest one came out
	UpdateCheckDays     *int       `json:"updateCheckDays,omitempty"`   // since the last search for updates
	RestartPending      *bool      `json:"restartPending,omitempty"`
	StoppedServices     *[]string  `json:"stoppedServices,omitempty"`
	UnexpectedRestarts7 *int       `json:"unexpectedRestarts7d,omitempty"`
	DiskErrors24        *int       `json:"diskErrors24h,omitempty"`
	HardwareErrors24    *int       `json:"hardwareErrors24h,omitempty"`
}

type antivirus struct {
	Name     string `json:"name"`
	Enabled  bool   `json:"enabled"`
	UpToDate *bool  `json:"upToDate,omitempty"`
}

// updateState is read less often, because Windows needs a while to answer.
type updateState struct {
	Missing    *int
	OldestDays *int
	CheckDays  *int
}

const (
	inspectEvery = 15 * time.Minute
	updatesEvery = 6 * time.Hour
	firstWait    = 2 * time.Minute // the first report waits this long for the first inspection
)

type inspection struct {
	health    diskHealth
	state     systemState
	updates   updateState
	updatesAt time.Time
	lists     softwareLists
}

// inspect asks the slow questions. It takes up to two minutes, so it runs beside the reporting loop.
func inspect(last inspection) inspection {
	now := inspection{updates: last.updates, updatesAt: last.updatesAt}
	var wg sync.WaitGroup
	try := func(what string, f func() error) {
		wg.Go(func() {
			if err := f(); err != nil {
				// The old result is dropped: reporting something as healthy without knowing would hide a failure.
				log.Printf("Could not read %s: %v", what, err)
			}
		})
	}
	try("disk health", func() (err error) { now.health, err = readDiskHealth(); return })
	try("the system's condition", func() (err error) { now.state, err = readSystemState(); return })
	try("installed programs", func() error {
		list, err := readPrograms()
		now.lists.programs = tidy(list)
		return err
	})
	try("services", func() error {
		list, err := readServices()
		now.lists.services = tidy(list)
		return err
	})
	if time.Since(last.updatesAt) > updatesEvery {
		try("missing updates", func() (err error) {
			now.updates, err = readUpdates()
			now.updatesAt = time.Now()
			return
		})
	}
	wg.Wait()
	now.state.MissingUpdates, now.state.MissingUpdateDays, now.state.UpdateCheckDays = now.updates.Missing, now.updates.OldestDays, now.updates.CheckDays
	return now
}

// Services that Windows or a program starts and stops by itself, although they are set to start automatically.
var selfStopping = []string{"edgeupdate", "gupdate", "googleupdater", "dbupdate", "brave", "sppsvc", "clr_optimization", "mapsbroker",
	"remoteregistry", "wbiosrvc", "cdpsvc", "gpsvc", "trustedinstaller", "shellhwdetection", "tiledatamodelsvc", "wuauserv", "bits", "usosvc", "dosvc"}

type stoppedService struct {
	Name, Title      string
	Exit             uint32
	Delayed, Trigger bool
}

const neverStarted = 1077 // Windows' code for a service that was not started since the computer was

func reallyStopped(list []stoppedService) []string {
	out := []string{}
	for _, s := range list {
		name := strings.ToLower(s.Name)
		if s.Trigger || slices.ContainsFunc(selfStopping, func(p string) bool { return strings.HasPrefix(name, p) }) {
			continue
		}
		if s.Delayed && (s.Exit == 0 || s.Exit == neverStarted) { // these may stop again when their work is done
			continue
		}
		title := s.Title
		if title == "" {
			title = s.Name
		}
		out = append(out, shorten(title, 100))
	}
	slices.Sort(out)
	return out[:min(len(out), 20)]
}

func shorten(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n])
	}
	return s
}

// securityProduct is an entry of Windows Security Center. Two bits of its state are of interest.
type securityProduct struct {
	Name  string
	State uint32
}

func (p securityProduct) on() bool      { return p.State&0x1000 != 0 }
func (p securityProduct) current() bool { return p.State&0x10 == 0 }

// parseSystemState reads what the PowerShell query prints. A section that failed is null.
func parseSystemState(raw []byte) (systemState, error) {
	var in struct {
		Center struct {
			Antivirus, Firewall []securityProduct
		}
		Defender *struct {
			On, Passive  bool
			SignatureAge int
		}
		OtherAntivirus string
		Firewall       *[]struct {
			Name string
			On   bool
		}
		FirewallService                                *bool
		RestartPending                                 *bool
		Stopped                                        *[]stoppedService
		UnexpectedRestarts, DiskErrors, HardwareErrors *int
		UptimeMinutes                                  float64
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return systemState{}, fmt.Errorf("unexpected answer: %w", err)
	}
	s := systemState{RestartPending: in.RestartPending, UnexpectedRestarts7: in.UnexpectedRestarts, DiskErrors24: in.DiskErrors, HardwareErrors24: in.HardwareErrors}

	if len(in.Center.Antivirus) > 0 { // Windows for PCs knows every antivirus
		best := in.Center.Antivirus[0]
		for _, p := range in.Center.Antivirus {
			if p.on() && (!best.on() || p.current() && !best.current()) {
				best = p
			}
		}
		current := best.current()
		s.Antivirus = &antivirus{Name: shorten(best.Name, 100), Enabled: best.on(), UpToDate: &current}
	} else if in.OtherAntivirus != "" { // Windows Server does not, but its driver shows that one is running
		s.Antivirus = &antivirus{Name: shorten(in.OtherAntivirus, 100), Enabled: true}
	} else if d := in.Defender; d != nil && !d.Passive {
		s.Antivirus = &antivirus{Name: "Microsoft Defender", Enabled: d.On}
		if d.On {
			current := d.SignatureAge <= 7
			s.Antivirus.UpToDate = &current
		}
	}

	other := slices.ContainsFunc(in.Center.Firewall, securityProduct.on)
	if in.Firewall != nil {
		off := []string{}
		for _, p := range *in.Firewall {
			if !other && (!p.On || in.FirewallService != nil && !*in.FirewallService) {
				off = append(off, p.Name)
			}
		}
		s.FirewallOff = &off
	}
	if in.Stopped != nil && in.UptimeMinutes > 10 { // some are still starting just after a restart
		stopped := reallyStopped(*in.Stopped)
		s.StoppedServices = &stopped
	}
	return s, nil
}

func parseUpdates(raw []byte) (updateState, error) {
	var in struct {
		updateState
		Error string
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return updateState{}, fmt.Errorf("unexpected answer: %w", err)
	}
	if in.Error != "" {
		return in.updateState, errors.New(shorten(in.Error, 300))
	}
	return in.updateState, nil
}
