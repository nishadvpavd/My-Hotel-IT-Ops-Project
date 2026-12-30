package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type config struct {
	Server      string `json:"server"`
	Key         string `json:"key"`
	Fingerprint string `json:"fingerprint,omitempty"` // of a console with its own certificate
	Kind        string `json:"kind,omitempty"`        // set only when the automatic guess is wrong
	UID         string `json:"uid,omitempty"`         // used only when the hardware has no usable id
	Community   string `json:"community,omitempty"`   // for reading printers and switches over SNMP, locked like the key
}

var kinds = []string{"computer", "laptop", "server", "pos"}

func newConfig(server, key, kind, print string) (config, error) {
	server, err := cleanServer(server)
	if err != nil {
		return config{}, err
	}
	if print != "" {
		if print, err = cleanFingerprint(print); err != nil {
			return config{}, err
		}
	}
	key = strings.TrimSpace(key)
	if !keyFormat.MatchString(key) {
		return config{}, errors.New("this is not an agent key. A key starts with itops_ and is shown once on the Agent keys page")
	}
	if kind != "" && !slices.Contains(kinds, kind) {
		return config{}, fmt.Errorf("the kind must be one of: %s", strings.Join(kinds, ", "))
	}
	return config{Server: server, Key: key, Kind: kind, Fingerprint: print}, nil
}

func loadConfig(path string) (config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return config{}, err
	}
	var c config
	if err := json.Unmarshal(raw, &c); err != nil {
		return config{}, fmt.Errorf("%s is damaged: %w", path, err)
	}
	if c.Key, err = unlockKey(c.Key); err != nil {
		return config{}, fmt.Errorf("cannot decrypt the key. Install the agent again: %w", err)
	}
	if c.Community != "" {
		if c.Community, err = unlockKey(c.Community); err != nil {
			return config{}, fmt.Errorf("cannot decrypt the SNMP community. Install the agent again: %w", err)
		}
	}
	checked, err := newConfig(c.Server, c.Key, c.Kind, c.Fingerprint)
	checked.UID, checked.Community = c.UID, c.Community
	return checked, err
}

func saveConfig(path string, c config) error {
	locked, err := lockKey(c.Key)
	if err != nil {
		return fmt.Errorf("cannot encrypt the key: %w", err)
	}
	c.Key = locked
	if c.Community != "" {
		if c.Community, err = lockKey(c.Community); err != nil {
			return fmt.Errorf("cannot encrypt the SNMP community: %w", err)
		}
	}
	raw, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	return writeProtected(path, raw)
}

// writeProtected locks the file down before anything goes into it.
func writeProtected(path string, raw []byte) error {
	tmp := path + ".new"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	if err := adminsOnly(tmp); err != nil {
		f.Close()
		return fmt.Errorf("cannot protect the file: %w", err)
	}
	if _, err = f.Write(raw); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// deviceUID prefers the hardware's own id. It survives a new Windows installation, and copies made
// from one disk image still count as different devices.
func deviceUID(cfg config) (string, error) {
	hw := readHardware()
	switch {
	case hw.serial != "":
		return "serial:" + hw.serial, nil
	case hw.uuid != "":
		return "uuid:" + hw.uuid, nil
	case cfg.UID != "":
		return cfg.UID, nil
	}
	return "", errors.New("this computer has no usable hardware id and none is saved. Install the agent again")
}

func randomUID() string { return "agent:" + strings.ToLower(rand.Text()) }

func configPath() string { return filepath.Join(configDir(), "config.json") }
