package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"text/tabwriter"
	"time"
)

// The collector checks the devices that cannot run an agent. It is a part of the agent on one
// computer in each branch, and works when that computer has a device list.

const (
	checkEvery    = 30 * time.Second
	missesForDrop = 3  // so one lost ping is no alert: a drop shows after about a minute and a half
	hitsForReturn = 2  // so a device that answers once in a while does not count as back
	checksKept    = 20 // ten minutes, for the share of lost checks
	checksNeeded  = 10
	atOnce        = 128
	perReport     = 200
	sleptAfter    = 2 * time.Minute // no round for this long means that this computer was asleep
)

type watched struct {
	target
	known, up    bool // known: enough checks to say something
	hits, misses int
	history      []bool // of the checks since the device came back
	latency      time.Duration
	drops        []time.Time
	changed      bool // since the last report
	details      details
	nextDetails  time.Time
}

func (w *watched) observe(ok bool, took time.Duration, now time.Time) {
	if ok {
		w.hits, w.misses, w.latency = w.hits+1, 0, took
	} else {
		w.hits, w.misses = 0, w.misses+1
	}
	switch {
	case !w.known && (ok || w.misses >= missesForDrop):
		w.known, w.up, w.changed = true, ok, true
	case w.known && w.up && w.misses >= missesForDrop:
		w.up, w.changed, w.history = false, true, nil
		w.drops = append(w.drops, now)
	case w.known && !w.up && w.hits >= hitsForReturn:
		w.up, w.changed = true, true
	}
	for len(w.drops) > 0 && now.Sub(w.drops[0]) > time.Hour {
		w.drops = w.drops[1:]
	}
	if w.known && w.up {
		w.history = append(w.history, ok)
		w.history = w.history[max(0, len(w.history)-checksKept):]
	}
}

func (w *watched) loss() float64 {
	if len(w.history) < checksNeeded {
		return 0
	}
	lost := 0
	for _, ok := range w.history {
		if !ok {
			lost++
		}
	}
	return math.Round(100 * float64(lost) / float64(len(w.history)))
}

func (w *watched) device(collector string) device {
	loss, drops := w.loss(), len(w.drops)
	r := &readings{LossPercent: &loss, DropsLastHour: &drops}
	d := device{UID: w.UID, Kind: w.Kind, Hostname: w.Name, IP: w.IP.String(), Reachable: w.up, Readings: r, Inventory: map[string]any{"collector": collector}}
	if !w.up {
		return d
	}
	ms := math.Round(float64(w.latency.Microseconds())/100) / 10
	r.LatencyMs = &ms
	r.Supplies, r.PrinterErrors, r.UptimeSeconds = w.details.supplies, w.details.errors, w.details.uptime.Truncate(time.Second).Seconds()
	d.Serial, d.Model = w.details.serial, w.details.model
	for k, v := range map[string]string{"networkName": w.details.name, "description": w.details.description} {
		if v != "" {
			d.Inventory[k] = v
		}
	}
	return d
}

type collector struct {
	cfg     config
	uid     string // of the agent on this computer
	file    watchedList
	devices []*watched

	probe   func(context.Context, target) (time.Duration, bool)
	details func(context.Context, target) (details, error)
	console func() bool

	lastRound time.Time
	due       time.Time // of the next report with every device
	failures  int
	networks  *networkWatch
	reading   chan struct{} // not nil while SNMP is being read
	found     sync.Map      // uid -> details, from the SNMP readers
}

func newCollector(cfg config, uid string) *collector {
	community := cfg.Community
	if community == "" {
		community = defaultCommunity
	}
	return &collector{cfg: cfg, uid: uid, file: watchedList{path: listPath()}, probe: probe, networks: newNetworkWatch(community),
		details: func(ctx context.Context, t target) (details, error) {
			return readSNMP(ctx, t.IP, 161, community, t.Kind)
		},
		console: func() bool { return consoleAnswers(cfg.Server) }}
}

func (c *collector) run(ctx context.Context) {
	tick := time.NewTicker(checkEvery)
	defer tick.Stop()
	for {
		list, changed, err := c.file.read()
		if err != nil {
			log.Printf("The device list could not be used: %v", err)
		}
		if changed {
			log.Printf("Checking %s from the device list.", countList(list))
			c.use(list)
		}
		if len(c.devices) > 0 {
			c.step(ctx)
		}
		c.networks.step(ctx, func(s seen) error {
			limit, cancel := context.WithTimeout(ctx, 30*time.Second)
			defer cancel()
			_, err := sendReport(limit, c.cfg, report{Source: "collector", Devices: []device{}, Seen: &s})
			return err
		})
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// use takes a new list and keeps what is known about the devices that stay.
func (c *collector) use(list []target) {
	old := map[string]*watched{}
	for _, w := range c.devices {
		old[w.UID] = w
	}
	c.devices = nil
	c.networks.use(list)
	for _, t := range list {
		if t.Kind == "network" {
			continue
		}
		w := &watched{target: t}
		if o := old[t.UID]; o != nil && o.IP == t.IP {
			w, w.target = o, t
		}
		c.devices = append(c.devices, w)
	}
	c.due = time.Time{}
}

func (c *collector) step(ctx context.Context) {
	now := time.Now().Round(0) // without the monotonic clock, which may stand still during sleep
	slept := !c.lastRound.IsZero() && now.Sub(c.lastRound) > sleptAfter
	c.lastRound = now
	if slept { // the network needs a moment
		for _, w := range c.devices {
			w.misses = 0
		}
		return
	}
	c.round(ctx)
	if ctx.Err() != nil {
		return
	}
	c.takeDetails()
	c.readDetails(ctx)
	c.report(ctx)
}

// round checks every device once.
func (c *collector) round(ctx context.Context) {
	type answer struct {
		took time.Duration
		ok   bool
	}
	answers := make([]answer, len(c.devices))
	inParallel(len(c.devices), func(i int) {
		answers[i].took, answers[i].ok = c.probe(ctx, c.devices[i].target)
	})
	if ctx.Err() != nil {
		return
	}
	answered := false
	for _, a := range answers {
		answered = answered || a.ok
	}
	// Nothing answers: is it this computer that lost the network? Then nothing is known about the others.
	if !answered && !c.console() {
		return
	}
	now := time.Now()
	for i, a := range answers {
		c.devices[i].observe(a.ok, a.took, now)
	}
}

func inParallel(n int, do func(i int)) {
	var wg sync.WaitGroup
	slots := make(chan struct{}, atOnce)
	for i := range n {
		slots <- struct{}{}
		wg.Go(func() { do(i); <-slots })
	}
	wg.Wait()
}

// readDetails asks printers and network devices about themselves, in the background because a device without SNMP takes seconds.
func (c *collector) readDetails(ctx context.Context) {
	if c.reading != nil {
		select {
		case <-c.reading:
			c.reading = nil
		default:
			return
		}
	}
	now := time.Now()
	var ask []target
	for _, w := range c.devices {
		if w.up && usesSNMP(w.Kind) && now.After(w.nextDetails) {
			ask = append(ask, w.target)
			w.nextDetails = now.Add(5*time.Minute - checkEvery/2)
			if w.Kind != "printer" { // nothing here raises an alert, so there is no hurry
				w.nextDetails = now.Add(time.Hour)
			}
		}
	}
	if len(ask) == 0 {
		return
	}
	done := make(chan struct{})
	c.reading = done
	go func() {
		defer close(done)
		inParallel(len(ask), func(i int) {
			if d, err := c.details(ctx, ask[i]); err == nil {
				c.found.Store(ask[i].UID, d)
			}
		})
	}()
}

func usesSNMP(kind string) bool {
	return kind != "computer" && kind != "laptop" && kind != "pos" && kind != "server"
}

func (c *collector) takeDetails() {
	for _, w := range c.devices {
		if d, ok := c.found.LoadAndDelete(w.UID); ok {
			first := w.details.description == "" && w.details.supplies == nil
			w.details = d.(details)
			w.changed = w.changed || first
		}
	}
	c.found.Clear() // of devices that left the list
}

// report sends every device when a report is due, and in between only those that changed.
func (c *collector) report(ctx context.Context) {
	all := !time.Now().Before(c.due)
	if !all && c.failures > 0 {
		return
	}
	var send []*watched
	for _, w := range c.devices {
		if w.known && (all || w.changed) {
			send = append(send, w)
		}
	}
	for len(send) > 0 {
		part := send[:min(perReport, len(send))]
		send = send[len(part):]
		list := make([]device, len(part))
		for i, w := range part {
			list[i] = w.device(c.uid)
		}
		limit, cancel := context.WithTimeout(ctx, 30*time.Second)
		wait, err := sendReport(limit, c.cfg, report{Source: "collector", Devices: list})
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			c.failures++
			if c.failures == 1 {
				log.Printf("Report on the checked devices failed, will keep trying: %v", err)
			}
			c.due = time.Now().Add(retryDelay(c.failures, errors.Is(err, errKey)))
			return
		}
		if c.failures > 0 {
			log.Print("Reporting on the checked devices again.")
		}
		c.failures = 0
		for _, w := range part {
			w.changed = false
		}
		if all && len(send) == 0 {
			c.due = time.Now().Add(wait - checkEvery/2) // the rounds are a fixed time apart
		}
	}
}

// consoleAnswers tells whether this computer has a working network.
func consoleAnswers(server string) bool {
	u, err := url.Parse(server)
	if err != nil {
		return false
	}
	if p, err := http.ProxyFromEnvironment(&http.Request{URL: u}); err == nil && p != nil {
		u = p
	}
	port := u.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443", "socks5": "1080"}[u.Scheme]
	}
	c, err := net.DialTimeout("tcp", net.JoinHostPort(u.Hostname(), port), 5*time.Second)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

// checkNow tries every device in a list and prints the result. It sends nothing to the console.
func checkNow(out io.Writer, list []target, community string) {
	c := newCollector(config{Community: community}, "")
	c.use(list)
	ctx := context.Background()
	inParallel(len(c.devices), func(i int) {
		w := c.devices[i]
		for !w.known {
			took, ok := c.probe(ctx, w.target)
			w.observe(ok, took, time.Now())
		}
		if w.up && usesSNMP(w.Kind) {
			w.details, _ = c.details(ctx, w.target)
		}
	})
	t := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	fmt.Fprintln(t, "NAME\tTYPE\tADDRESS\tANSWERS\tSAYS")
	up := 0
	for _, w := range c.devices {
		answer, says := "no", w.details.description
		if w.up {
			up++
			answer = fmt.Sprintf("%.1f ms", float64(w.latency.Microseconds())/1000)
		}
		if w.Kind == "printer" && w.up {
			var parts []string
			for _, s := range w.details.supplies {
				if s.Percent != nil {
					parts = append(parts, fmt.Sprintf("%s %.0f%%", s.Name, *s.Percent))
				} else {
					parts = append(parts, s.Name+" level unknown")
				}
			}
			if says = strings.Join(append(parts, w.details.errors...), ", "); says == "" {
				says = "no toner levels. Check that SNMP is on in the printer and that the community is right"
			}
		}
		fmt.Fprintf(t, "%s\t%s\t%s\t%s\t%s\n", w.Name, w.Kind, w.IP, answer, says)
	}
	t.Flush()
	fmt.Fprintf(out, "%d of %d devices answer.\n", up, len(c.devices))
	if len(c.networks.networks) > 0 {
		for _, n := range c.networks.look(ctx, c.networks.networks, c.networks.routers).Networks {
			fmt.Fprintf(out, "Network %s, %s: %d devices found.\n", n.Name, n.CIDR, n.Found)
			if n.Found == 0 {
				fmt.Fprintln(out, "  This computer is not in that network, and no switch or firewall in the list told it over SNMP which devices are there.")
			}
		}
	}
}
