package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// The fields follow docs/agent-api.md, version 1.

type report struct {
	Source  string   `json:"source"`
	Devices []device `json:"devices"`
	Seen    *seen    `json:"seen,omitempty"` // only from a collector that watches networks
}

type device struct {
	UID          string         `json:"uid"`
	Kind         string         `json:"kind,omitempty"`
	Hostname     string         `json:"hostname,omitempty"`
	IP           string         `json:"ip,omitempty"`
	MAC          string         `json:"mac,omitempty"`
	Serial       string         `json:"serial,omitempty"`
	Manufacturer string         `json:"manufacturer,omitempty"`
	Model        string         `json:"model,omitempty"`
	OS           string         `json:"os,omitempty"`
	Reachable    bool           `json:"reachable"`
	Inventory    map[string]any `json:"inventory,omitempty"`
	Readings     *readings      `json:"readings,omitempty"`
	Programs     []software     `json:"programs,omitempty"`
	Services     []software     `json:"services,omitempty"`
}

type readings struct {
	Disks         []disk       `json:"disks,omitempty"`
	Memory        *memory      `json:"memory,omitempty"`
	CPUPercent    *float64     `json:"cpuPercent,omitempty"`
	UptimeSeconds float64      `json:"uptimeSeconds,omitempty"`
	System        *systemState `json:"system,omitempty"`

	// Only of devices that the collector checks.
	Supplies      []supply `json:"supplies,omitempty"`
	PrinterErrors []string `json:"printerErrors,omitzero"` // an empty list clears the last one
	LatencyMs     *float64 `json:"latencyMs,omitempty"`
	LossPercent   *float64 `json:"lossPercent,omitempty"`
	DropsLastHour *int     `json:"dropsLastHour,omitempty"`
}

type supply struct {
	Name    string   `json:"name"`
	Percent *float64 `json:"percent,omitempty"`
}

type disk struct {
	Name         string  `json:"name"`
	TotalBytes   uint64  `json:"totalBytes,omitempty"`
	FreeBytes    *uint64 `json:"freeBytes,omitempty"`
	Health       string  `json:"health,omitempty"`
	TemperatureC int     `json:"temperatureC,omitempty"`
	WearPercent  int     `json:"wearPercent,omitempty"`
}

type memory struct {
	TotalBytes uint64 `json:"totalBytes"`
	UsedBytes  uint64 `json:"usedBytes"`
}

var (
	keyFormat      = regexp.MustCompile(`^itops_[\w-]{20,100}$`)
	errCertificate = errors.New("the console's certificate is not the one that was confirmed. Another computer may be pretending to be the console, or the console has a new certificate: check it and install the agent again")
	errKey         = errors.New("the console refused the agent key: it is wrong or switched off")
)

// cleanServer accepts what a person is likely to type and returns the console's base address.
func cleanServer(s string) (string, error) {
	s = strings.TrimSpace(s)
	if !strings.Contains(s, "://") {
		s = "https://" + s
	}
	u, err := url.Parse(s)
	if err != nil || u.Hostname() == "" || u.User != nil {
		return "", fmt.Errorf("%q is not a valid console address", s)
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopback(u.Hostname())) {
		return "", errors.New("the console address must start with https://, so that the key and the reports are encrypted")
	}
	return u.Scheme + "://" + u.Host, nil
}

func isLoopback(host string) bool {
	ip := net.ParseIP(host)
	return host == "localhost" || ip != nil && ip.IsLoopback()
}

// clientFor checks the console's certificate in the usual way, or, for a console inside the hotel
// that has its own certificate, against the fingerprint that was confirmed when the agent was installed.
func clientFor(cfg config) *http.Client {
	conf := &tls.Config{MinVersion: tls.VersionTLS12}
	if cfg.Fingerprint != "" {
		conf.InsecureSkipVerify = true // replaced by the stricter check below: only this one certificate will do
		conf.VerifyConnection = func(s tls.ConnectionState) error {
			if got := fingerprint(s.PeerCertificates[0]); got != cfg.Fingerprint {
				return errCertificate
			}
			return nil
		}
	}
	return &http.Client{
		Timeout: 60 * time.Second,
		// A new connection for every report: they are minutes apart.
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: conf, DisableKeepAlives: true},
		// Following a redirect could hand the key to another site.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func fingerprint(c *x509.Certificate) string {
	sum := sha256.Sum256(c.Raw)
	return hex.EncodeToString(sum[:])
}

// cleanFingerprint accepts the usual ways to write one, such as AA:BB:CC.
func cleanFingerprint(s string) (string, error) {
	s = strings.ToLower(strings.NewReplacer(":", "", " ", "", "-", "").Replace(s))
	if raw, err := hex.DecodeString(s); err != nil || len(raw) != sha256.Size {
		return "", errors.New("the certificate fingerprint must have 64 digits and letters from a to f")
	}
	return s, nil
}

// unknownCertificate returns the fingerprint of a console in the local network whose certificate no
// authority has signed, so that a person can compare it. It is empty in every other case: for an
// address on the internet such a certificate is a sign of trouble and nobody is asked.
func unknownCertificate(server string) string {
	u, err := url.Parse(server)
	if err != nil || u.Scheme != "https" {
		return ""
	}
	ip := net.ParseIP(u.Hostname())
	if ip == nil || !(ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast()) {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = "443"
	}
	address, dialer := net.JoinHostPort(u.Hostname(), port), &net.Dialer{Timeout: 15 * time.Second}
	if c, err := tls.DialWithDialer(dialer, "tcp", address, &tls.Config{MinVersion: tls.VersionTLS12}); err == nil {
		c.Close()
		return ""
	}
	// Nothing is sent over this connection. It only fetches the certificate.
	c, err := tls.DialWithDialer(dialer, "tcp", address, &tls.Config{MinVersion: tls.VersionTLS12, InsecureSkipVerify: true})
	if err != nil {
		return ""
	}
	defer c.Close()
	return fingerprint(c.ConnectionState().PeerCertificates[0])
}

// send delivers a report on this computer.
func send(ctx context.Context, cfg config, d device) (time.Duration, error) {
	return sendReport(ctx, cfg, report{Source: "agent", Devices: []device{d}})
}

// sendReport delivers one report and returns how long the console wants to wait for the next one.
func sendReport(ctx context.Context, cfg config, r report) (time.Duration, error) {
	body, err := json.Marshal(r)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Server+"/api/agent/v1/report", bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Key)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "itops-agent/"+version)
	res, err := clientFor(cfg).Do(req)
	if errors.Is(err, errCertificate) {
		return 0, errCertificate
	}
	if err != nil {
		return 0, fmt.Errorf("cannot reach the console: %w", err)
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
	if err != nil {
		return 0, fmt.Errorf("cannot read the console's answer: %w", err)
	}
	var a struct {
		Accepted          int    `json:"accepted"`
		NextReportSeconds int    `json:"nextReportSeconds"`
		Error             string `json:"error"`
	}
	jsonErr := json.Unmarshal(answer, &a)
	switch {
	case res.StatusCode == http.StatusUnauthorized:
		return 0, errKey
	case res.StatusCode != http.StatusOK:
		return 0, fmt.Errorf("the console answered %s %s", res.Status, a.Error)
	case jsonErr != nil || a.Accepted != len(r.Devices):
		return 0, fmt.Errorf("%s does not answer like the IT operations console", cfg.Server)
	}
	return clampInterval(a.NextReportSeconds), nil
}

func clampInterval(seconds int) time.Duration {
	if seconds <= 0 {
		seconds = 300
	}
	return time.Duration(min(max(seconds, 60), 3600)) * time.Second
}
