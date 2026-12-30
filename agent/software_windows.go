package main

import (
	"regexp"
	"strings"

	"golang.org/x/sys/windows/registry"
)

const uninstallPath = `SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall`

// readPrograms lists what Windows shows under installed apps: for everyone, and for each user who is signed in.
// Programs that run without being installed, and apps from the Microsoft Store, are not in there.
func readPrograms() ([]software, error) {
	var out []software
	if err := uninstallKeys(&out, registry.LOCAL_MACHINE, uninstallPath); err != nil {
		return nil, err
	}
	uninstallKeys(&out, registry.LOCAL_MACHINE, `SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall`)
	if users, err := registry.USERS.ReadSubKeyNames(-1); err == nil {
		for _, user := range users {
			if strings.HasPrefix(user, "S-1-5-21-") && !strings.HasSuffix(user, "_Classes") {
				uninstallKeys(&out, registry.USERS, user+`\`+uninstallPath)
			}
		}
	}
	return out, nil
}

func uninstallKeys(out *[]software, root registry.Key, path string) error {
	k, err := registry.OpenKey(root, path, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return err
	}
	defer k.Close()
	names, err := k.ReadSubKeyNames(-1)
	if err != nil {
		return err
	}
	for _, name := range names {
		p, err := registry.OpenKey(k, name, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		text := func(v string) string { s, _, _ := p.GetStringValue(v); return strings.TrimSpace(s) }
		hidden, _, _ := p.GetIntegerValue("SystemComponent")
		if title := text("DisplayName"); title != "" && hidden != 1 && text("ParentKeyName") == "" {
			*out = append(*out, software{Name: title, Version: text("DisplayVersion"), Origin: text("Publisher")})
		}
		p.Close()
	}
	return nil
}

// Windows makes a copy of some services for each user who signs in, with a random ending.
var perUser = regexp.MustCompile(`_[0-9a-f]{4,}$`)

func readServices() ([]software, error) {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Services`, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		return nil, err
	}
	defer k.Close()
	names, err := k.ReadSubKeyNames(-1)
	if err != nil {
		return nil, err
	}
	var out []software
	for _, name := range names {
		s, err := registry.OpenKey(k, name, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		kind, _, _ := s.GetIntegerValue("Type")
		file, _, _ := s.GetStringValue("ImagePath")
		own := name == serviceName && strings.EqualFold(strings.Trim(file, `"`), programPath())
		if kind&0x30 != 0 && file != "" && !own && !perUser.MatchString(name) { // a service, not a driver
			title, err := s.GetMUIStringValue("DisplayName")
			if err != nil || title == "" || strings.HasPrefix(title, "@") {
				title = name
			} else if title != name {
				title += " (" + name + ")"
			}
			out = append(out, software{Name: title, Origin: file})
		}
		s.Close()
	}
	return out, nil
}
