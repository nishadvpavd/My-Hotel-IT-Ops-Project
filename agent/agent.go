package main

import (
	"context"
	"errors"
	"log"
	"math"
	"math/rand/v2"
	"net"
	"net/url"
	"os"
	"time"
)

type event int

const (
	evStop     event = iota // the service was stopped or removed: say nothing, so the console notices the silence
	evShutdown              // the computer is being shut down or restarted
	evSleep
	evWake
)

const (
	sampleEvery = 30 * time.Second
	firstRetry  = 30 * time.Second
	lastWords   = 5 * time.Second
)

// load averages memory and processor use over the last minutes, so a short peak does not look like a problem.
type load struct {
	last     cpuTimes
	mem, cpu []float64
	memTotal uint64
}

type cpuTimes struct{ busy, total uint64 }

const samplesKept = 10 // five minutes

func keep(list []float64, x float64) []float64 {
	list = append(list, x)
	return list[max(0, len(list)-samplesKept):]
}

func average(list []float64) float64 {
	sum := 0.0
	for _, x := range list {
		sum += x
	}
	return sum / float64(len(list))
}

func (l *load) sample() {
	if m, err := readMemory(); err == nil && m.TotalBytes > 0 {
		l.memTotal = m.TotalBytes
		l.mem = keep(l.mem, float64(m.UsedBytes))
	}
	if t, err := readCPU(); err == nil {
		if l.last.total > 0 && t.total > l.last.total && t.busy >= l.last.busy {
			l.cpu = keep(l.cpu, 100*float64(t.busy-l.last.busy)/float64(t.total-l.last.total))
		}
		l.last = t
	}
}

func (l *load) into(r *readings) {
	if len(l.mem) > 0 {
		r.Memory = &memory{TotalBytes: l.memTotal, UsedBytes: uint64(average(l.mem))}
	}
	if len(l.cpu) > 0 {
		p := min(100, math.Round(average(l.cpu)*10)/10)
		r.CPUPercent = &p
	}
}

type agent struct {
	cfg         config
	uid         string
	load        load
	seen        inspection
	listsSent   [32]byte // checksum of the software lists the console has
	listsSentAt time.Time
}

func newAgent(cfg config) (*agent, error) {
	uid, err := deviceUID(cfg)
	if err != nil {
		return nil, err
	}
	return &agent{cfg: cfg, uid: uid}, nil
}

func (a *agent) describe() device {
	hw := readHardware()
	sys := readSystem(hw)
	d := device{UID: a.uid, Kind: sys.kind, Serial: hw.serial, Manufacturer: hw.manufacturer, Model: hw.model, OS: sys.os, Reachable: true}
	if a.cfg.Kind != "" {
		d.Kind = a.cfg.Kind
	}
	d.Hostname, _ = os.Hostname()
	d.IP, d.MAC = networkIdentity(a.cfg.Server)

	r := &readings{Disks: withHealth(readVolumes(), a.seen.health), UptimeSeconds: readUptime().Truncate(time.Second).Seconds(), System: &a.seen.state}
	a.load.into(r)
	d.Readings = r

	inv := map[string]any{"agentVersion": version, "powerState": "running"}
	for k, v := range map[string]string{"processor": sys.cpu, "osVersion": sys.osVersion} {
		if v != "" {
			inv[k] = v
		}
	}
	if len(hw.memoryModules) > 0 {
		inv["memoryModules"] = hw.memoryModules
	}
	if len(a.seen.health.Physical) > 0 {
		inv["physicalDisks"] = a.seen.health.Physical
	}
	d.Inventory = inv
	if a.seen.lists.sum() != a.listsSent || time.Since(a.listsSentAt) > listsAgainAfter {
		d.Programs, d.Services = a.seen.lists.programs, a.seen.lists.services
	}
	return d
}

// run reports until the service is stopped or the computer shuts down.
func (a *agent) run(events <-chan event) {
	// The checks of other devices run beside this loop, which must stay free for a shutdown.
	ctx, stopChecks := context.WithCancel(context.Background())
	defer stopChecks()
	go newCollector(a.cfg, a.uid).run(ctx)

	a.load.sample()
	time.Sleep(2 * time.Second)
	a.load.sample()

	sampler := time.NewTicker(sampleEvery)
	defer sampler.Stop()
	due := time.NewTimer(firstWait)
	defer due.Stop()

	inspected := make(chan inspection, 1)
	look := func() {
		last := a.seen
		go func() { inspected <- inspect(last) }()
	}
	look()
	again := time.NewTimer(inspectEvery)
	again.Stop()
	defer again.Stop()
	first := true

	var (
		done     chan result // not nil while a report is on its way
		cancel   context.CancelFunc
		failures int
		lastErr  = "none yet"
	)
	abandon := func() {
		if done != nil {
			cancel()
			<-done
			done = nil
		}
	}
	for {
		select {
		case e := <-events:
			switch e {
			case evStop:
				abandon()
				return
			case evShutdown, evSleep:
				abandon()
				if e == evShutdown {
					stopChecks()
				}
				state := map[event]string{evShutdown: "shutdown", evSleep: "sleep"}[e]
				a.sayGoodbye(state)
				if e == evShutdown {
					return
				}
				due.Reset(5 * time.Minute) // in case Windows does not say that it woke up
			case evWake:
				abandon()
				a.load = load{}
				a.load.sample()
				failures = 0
				due.Reset(10 * time.Second) // the network needs a moment
			}
		case <-sampler.C:
			a.load.sample()
		case a.seen = <-inspected:
			again.Reset(inspectEvery)
			if first { // without it a restart of the agent would clear every alert for a moment
				first = false
				if done == nil {
					due.Reset(0)
				}
			}
		case <-again.C:
			look()
		case <-due.C:
			done, cancel = a.start()
		case r := <-done:
			cancel()
			done = nil
			msg := ""
			if r.err != nil {
				msg = r.err.Error()
				failures++
				r.wait = retryDelay(failures, errors.Is(r.err, errKey))
			} else {
				failures = 0
				if r.withLists {
					a.listsSent, a.listsSentAt = r.lists, time.Now()
				}
			}
			if msg != lastErr { // a long outage is one line in the log, not one line for every try
				if msg == "" {
					log.Print("Reporting to the console.")
				} else {
					log.Printf("Report failed, will keep trying: %s", msg)
				}
				lastErr = msg
			}
			due.Reset(jitter(r.wait))
		}
	}
}

type result struct {
	wait      time.Duration
	err       error
	lists     [32]byte
	withLists bool
}

// start sends a report in the background, so that a shutdown does not have to wait for it.
func (a *agent) start() (chan result, context.CancelFunc) {
	d := a.describe()
	sum, withLists := a.seen.lists.sum(), d.Programs != nil || d.Services != nil
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan result, 1)
	go func() {
		wait, err := send(ctx, a.cfg, d)
		done <- result{wait, err, sum, withLists}
	}()
	return done, cancel
}

// sayGoodbye tells the console that the silence that follows is expected.
func (a *agent) sayGoodbye(state string) {
	ctx, cancel := context.WithTimeout(context.Background(), lastWords)
	defer cancel()
	_, err := send(ctx, a.cfg, device{UID: a.uid, Reachable: true, Inventory: map[string]any{"powerState": state}})
	log.Printf("The computer is going to %s. Console told: %v", state, err == nil)
}

func retryDelay(failures int, badKey bool) time.Duration {
	if badKey {
		return 15 * time.Minute
	}
	return min(firstRetry<<min(failures-1, 4), 5*time.Minute)
}

// jitter spreads the reports of many computers that were switched on together. It never waits longer than asked.
func jitter(d time.Duration) time.Duration {
	return d - time.Duration(rand.Int64N(int64(d)/10+1))
}

// networkIdentity returns the address of the network card that is used to reach the console.
func networkIdentity(server string) (ip, mac string) {
	u, err := url.Parse(server)
	if err != nil {
		return "", ""
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	var local net.IP
	// Connecting a UDP socket sends nothing. It only asks the system which route it would take.
	for _, target := range []string{net.JoinHostPort(u.Hostname(), port), "192.0.2.1:443"} {
		c, err := net.DialTimeout("udp", target, 5*time.Second)
		if err != nil {
			continue
		}
		addr := c.LocalAddr().(*net.UDPAddr).IP
		c.Close()
		if !addr.IsLoopback() {
			local = addr
			break
		}
	}
	if local == nil {
		return "", ""
	}
	cards, _ := net.Interfaces()
	for _, card := range cards {
		addrs, _ := card.Addrs()
		for _, x := range addrs {
			if n, ok := x.(*net.IPNet); ok && n.IP.Equal(local) {
				if len(card.HardwareAddr) == 6 {
					mac = card.HardwareAddr.String()
				}
				return local.String(), mac
			}
		}
	}
	return local.String(), ""
}
