package main

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

type physicalDisk struct {
	Number      string `json:"number"`
	Name        string `json:"name"`
	Serial      string `json:"serial,omitempty"`
	Type        string `json:"type,omitempty"`
	Bytes       uint64 `json:"bytes,omitempty"`
	Health      string `json:"health"`
	WearUsed    *int   `json:"wearUsedPercent,omitempty"`
	Temperature int    `json:"temperatureC,omitempty"`
}

type diskHealth struct {
	Physical []physicalDisk
	Volumes  map[string][]string // volume name to the numbers of the disks it is on
}

// parseDiskHealth reads what the PowerShell query prints. Health comes as Windows' own numbers,
// because its words change with the display language.
func parseDiskHealth(raw []byte) (diskHealth, error) {
	var in struct {
		Disks []struct {
			Number, Name, Serial string
			Media, Health        int
			Size                 uint64
			Wear, Temperature    *int
			Predict              bool
		}
		Volumes []struct {
			Letter string
			Disk   string
		}
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		return diskHealth{}, fmt.Errorf("unexpected answer: %w", err)
	}
	out := diskHealth{Volumes: map[string][]string{}}
	for _, d := range in.Disks {
		health, ok := map[int]string{0: "Healthy", 1: "Warning", 2: "Unhealthy"}[d.Health]
		if !ok {
			health = "Unknown"
		}
		if d.Predict {
			health = "Failure predicted"
		}
		p := physicalDisk{Number: d.Number, Name: strings.TrimSpace(d.Name), Serial: strings.TrimSpace(d.Serial),
			Type: map[int]string{3: "HDD", 4: "SSD", 5: "SCM"}[d.Media], Bytes: d.Size, Health: health}
		if d.Wear != nil && *d.Wear > 0 && *d.Wear <= 100 { // many disks answer 0 when they do not know
			p.WearUsed = d.Wear
		}
		if d.Temperature != nil && *d.Temperature > 0 && *d.Temperature < 120 {
			p.Temperature = *d.Temperature
		}
		out.Physical = append(out.Physical, p)
	}
	for _, v := range in.Volumes {
		name := v.Letter + ":"
		out.Volumes[name] = append(out.Volumes[name], v.Disk)
	}
	return out, nil
}

var badness = []string{"Unknown", "Healthy", "Warning", "Unhealthy", "Failure predicted"}

// withHealth gives each volume the health of the worst disk it is on. A bad disk that carries
// no volume, such as one member of a mirror, gets a line of its own so that it is not missed.
func withHealth(volumes []disk, h diskHealth) []disk {
	shown := map[string]bool{}
	for i, v := range volumes {
		worst := -1
		for _, p := range h.Physical {
			if slices.Contains(h.Volumes[v.Name], p.Number) {
				worst = max(worst, slices.Index(badness, p.Health))
				shown[p.Number] = true
				volumes[i].TemperatureC = max(volumes[i].TemperatureC, p.Temperature)
				if p.WearUsed != nil {
					volumes[i].WearPercent = max(volumes[i].WearPercent, *p.WearUsed)
				}
			}
		}
		if worst >= 0 {
			volumes[i].Health = badness[worst]
		}
	}
	for _, p := range h.Physical {
		if !shown[p.Number] && slices.Index(badness, p.Health) > 1 {
			volumes = append(volumes, disk{Name: strings.TrimSpace("Disk " + p.Number + " " + p.Name), TotalBytes: p.Bytes, Health: p.Health})
		}
	}
	return volumes[:min(len(volumes), 64)]
}
