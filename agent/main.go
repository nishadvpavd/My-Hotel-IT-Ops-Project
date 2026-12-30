// The monitoring agent of the Hotel IT Operations Console. It runs as a service on a PC or
// server and reports that computer's details, disks, memory and processor to the console.
// On one computer in each branch it can also check the devices that cannot run an agent.
// It accepts no connections and runs no commands from the console.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var version = "dev"

const usage = `Monitoring agent of the Hotel IT Operations Console, version %s

  itops-agent install --server https://console.example.com --key itops_...
              [--kind computer|laptop|server|pos] [--fingerprint ...]
              [--devices list.csv] [--snmp-community ...]
  itops-agent uninstall
  itops-agent status      show the settings and send a report now
  itops-agent show        print what would be sent, and send nothing
  itops-agent check [--snmp-community ...] [list.csv]
                          try the devices in the list now, and send nothing
  itops-agent devices list.csv    check the devices in this list from now on
  itops-agent devices off         stop checking other devices

On Windows you can also open the program and answer its questions.
`

func main() {
	if handled, err := runAsService(); handled {
		if err != nil {
			log.Fatal(err)
		}
		return
	}
	if len(os.Args) < 2 {
		openedByHand()
		return
	}
	if err := command(os.Args[1], os.Args[2:]); err != nil {
		fmt.Fprintln(os.Stderr, "Error:", err)
		os.Exit(1)
	}
}

func command(name string, args []string) error {
	switch name {
	case "install":
		f := flag.NewFlagSet("install", flag.ExitOnError)
		server := f.String("server", "", "address of the console")
		key := f.String("key", "", "agent key of this branch")
		kind := f.String("kind", "", "computer, laptop, server or pos, if the automatic choice is wrong")
		print := f.String("fingerprint", "", "certificate fingerprint of a console inside the local network")
		devices := f.String("devices", "", "list of other devices that this computer checks")
		community := f.String("snmp-community", "", "read community of printers and switches, if it is not public")
		f.Parse(args)
		if f.NArg() > 0 || *server == "" || *key == "" {
			return errors.New("give both --server and --key")
		}
		return install(options{*server, *key, *kind, *print, *devices, *community})
	case "check":
		community, path := "", listPath()
		if cfg, err := loadConfig(configPath()); err == nil {
			community = cfg.Community
		}
		f := flag.NewFlagSet("check", flag.ExitOnError)
		f.StringVar(&community, "snmp-community", community, "read community of printers and switches")
		f.Parse(args)
		if f.NArg() > 0 {
			path = f.Arg(0)
		}
		list, _, err := readList(path)
		if err != nil {
			return fmt.Errorf("cannot use the device list: %w", err)
		}
		fmt.Printf("Checking %d devices. This can take a minute.\n", len(list))
		checkNow(os.Stdout, list, community)
		return nil
	case "devices":
		if len(args) != 1 {
			return errors.New("give the file with the device list, or off")
		}
		if err := requireAdmin(); err != nil {
			return err
		}
		if _, err := loadConfig(configPath()); err != nil {
			return errors.New("install the agent on this computer first")
		}
		if args[0] == "off" {
			if err := os.Remove(listPath()); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			fmt.Println("This computer no longer checks other devices. Remove them in the console under Monitored devices.")
			return nil
		}
		return useList(args[0])
	case "uninstall":
		if err := requireAdmin(); err != nil {
			return err
		}
		if err := removeService(); err != nil {
			return err
		}
		fmt.Println("The agent was removed. The console will show this computer as not reporting.")
		return nil
	case "status":
		cfg, err := loadConfig(configPath())
		if err != nil {
			return fmt.Errorf("cannot read the settings. Is the agent installed, and are you an administrator? %w", err)
		}
		fmt.Printf("Console:  %s\nKey:      %s…\nService:  %s\n", cfg.Server, cfg.Key[:10], serviceState())
		return tryOnce(cfg)
	case "show":
		d, err := once(config{Server: "https://localhost", UID: "example"})
		if err != nil {
			return err
		}
		e := json.NewEncoder(os.Stdout)
		e.SetEscapeHTML(false)
		e.SetIndent("", "  ")
		return e.Encode(d)
	case "version":
		fmt.Println(version)
		return nil
	}
	fmt.Printf(usage, version)
	return nil
}

func once(cfg config) (device, error) {
	a, err := newAgent(cfg)
	if err != nil {
		return device{}, err
	}
	a.load.sample()
	time.Sleep(time.Second)
	a.load.sample()
	a.seen = inspect(inspection{})
	return a.describe(), nil
}

func tryOnce(cfg config) error {
	d, err := once(cfg)
	if err != nil {
		return err
	}
	if _, err = send(context.Background(), cfg, d); err != nil {
		return err
	}
	fmt.Printf("The console accepted a report from %s.\n", d.Hostname)
	return nil
}

func useList(path string) error {
	list, raw, err := readList(path)
	if err != nil {
		return fmt.Errorf("cannot use the device list: %w", err)
	}
	if err := saveList(raw); err != nil {
		return err
	}
	fmt.Printf("This computer checks %d devices. They appear in the console within a few minutes.\n", len(list))
	return nil
}

type options struct{ server, key, kind, print, devices, community string }

// install checks the address and key with a real report first, so a typing mistake shows now and not as silence later.
func install(o options) error {
	cfg, err := newConfig(o.server, o.key, o.kind, o.print)
	if err != nil {
		return err
	}
	cfg.Community = strings.TrimSpace(o.community)
	if o.devices != "" {
		if _, _, err := readList(o.devices); err != nil {
			return fmt.Errorf("cannot use the device list: %w", err)
		}
	}
	if err := requireAdmin(); err != nil {
		return err
	}
	if old, err := loadConfig(configPath()); err == nil {
		cfg.UID = old.UID
		if cfg.Community == "" {
			cfg.Community = old.Community
		}
	}
	if _, err := deviceUID(cfg); err != nil {
		cfg.UID = randomUID()
	}
	if err := tryOnce(cfg); err != nil {
		return err
	}
	if err := stopService(); err != nil {
		return err
	}
	if err := os.MkdirAll(configDir(), 0o755); err != nil {
		return err
	}
	if err := saveConfig(configPath(), cfg); err != nil {
		return err
	}
	if o.devices != "" { // without a new list, the one from before stays in use
		if err := useList(o.devices); err != nil {
			return err
		}
	}
	if err := copySelf(programPath()); err != nil {
		return fmt.Errorf("cannot copy the program: %w", err)
	}
	if err := addService(programPath()); err != nil {
		return err
	}
	fmt.Println("The agent is installed. It starts with this computer and reports by itself.")
	return nil
}

func copySelf(target string) error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if a, err := os.Stat(self); err == nil {
		if b, err := os.Stat(target); err == nil && os.SameFile(a, b) {
			return nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	in, err := os.Open(self)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := target + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	_, err = io.Copy(out, in)
	if e := out.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(tmp, target)
}

// askAndInstall is for a person who double-clicked the program.
func askAndInstall() {
	in := bufio.NewReader(os.Stdin)
	ask := func(q string) string {
		fmt.Print(q)
		s, _ := in.ReadString('\n')
		return strings.TrimSpace(s)
	}
	fmt.Printf("Hotel IT Operations Console - monitoring agent %s\n\n", version)
	list, community := "", ""
	if path := listBeside(); path != "" {
		if found, _, err := readList(path); err != nil {
			fmt.Printf("%s cannot be used, so this PC will not check other devices: %v\n\n", path, err)
		} else {
			fmt.Printf("Found a list of %d devices: %s\n", len(found), path)
			if strings.EqualFold(ask("Type yes if this PC should check them. It should be a PC that is always on: "), "yes") {
				list = path
				community = ask("SNMP read community of your printers and switches (press Enter for the usual one, public): ")
			}
			fmt.Println()
		}
	}
	if _, err := loadConfig(configPath()); err == nil && list != "" && community == "" {
		if strings.EqualFold(ask("The agent is already installed here. Type yes to change only the device list: "), "yes") {
			if err := useList(list); err != nil {
				fmt.Println("\nNot changed:", err)
			}
			ask("\nPress Enter to close.")
			return
		}
	}
	server, key := ask("Address of your console (for example https://console.example.com): "), ask("Agent key of this branch (right-click to paste): ")
	fmt.Println("\nChecking…")
	print := ""
	if clean, err := cleanServer(server); err == nil {
		if print = unknownCertificate(clean); print != "" {
			fmt.Printf("\nThis console is in the local network and has its own certificate. Its fingerprint is:\n\n  %s\n\nCompare it with the fingerprint in the console's Start window.\n", inGroups(print))
			if !strings.EqualFold(ask("Type yes if they are the same: "), "yes") {
				fmt.Println("\nNot installed. If they differ, another computer may be pretending to be the console.")
				ask("\nPress Enter to close.")
				return
			}
		}
	}
	if err := install(options{server: server, key: key, print: print, devices: list, community: community}); err != nil {
		fmt.Println("\nNot installed:", err)
	}
	ask("\nPress Enter to close.")
}

// listBeside finds a device list in the folder where the program was opened. Browsers add a number to a second download.
func listBeside() string {
	self, err := os.Executable()
	if err != nil {
		return ""
	}
	found, _ := filepath.Glob(filepath.Join(filepath.Dir(self), "itops-devices*.csv"))
	newest, when := "", time.Time{}
	for _, f := range found {
		if s, err := os.Stat(f); err == nil && s.ModTime().After(when) {
			newest, when = f, s.ModTime()
		}
	}
	return newest
}

// inGroups makes a fingerprint easier to compare.
func inGroups(s string) string {
	var out []string
	for ; len(s) > 4; s = s[4:] {
		out = append(out, s[:4])
	}
	return strings.Join(append(out, s), " ")
}

// openLog keeps at most two small log files beside the settings.
func openLog() {
	path := filepath.Join(configDir(), "agent.log")
	if s, err := os.Stat(path); err == nil && s.Size() > 1<<20 {
		os.Rename(path, path+".old")
	}
	if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
		log.SetOutput(f)
	}
}
