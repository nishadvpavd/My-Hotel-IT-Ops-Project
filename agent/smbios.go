package main

import (
	"encoding/binary"
	"encoding/hex"
	"regexp"
	"strings"
)

// hardware is what the computer's firmware says about it (SMBIOS tables, the same on Windows and Linux).
type hardware struct {
	manufacturer, model, serial, uuid string
	chassis                           byte
	memoryModules                     []memoryModule
}

type memoryModule struct {
	Slot         string `json:"slot"`
	Bytes        uint64 `json:"bytes"`
	Manufacturer string `json:"manufacturer,omitempty"`
	PartNumber   string `json:"partNumber,omitempty"`
}

// Values that PC makers leave in place of a real one. Two computers with the same one would look like one device.
var junk = regexp.MustCompile(`(?i)^(0+|f+|x+|\.+|-+|0?123456789\w*|none|n/?a|null|unknown|invalid|empty|default( string)?|(system )?serial( number)?|system (manufacturer|product name|serial number)|(chassis|base board) serial number|to be filled by o\.?e\.?m\.?|o\.?e\.?m\.?|not (specified|applicable|available|provided|settable)|no asset.*)$`)

func real(s string) string {
	s = strings.TrimSpace(s)
	if junk.MatchString(s) {
		return ""
	}
	return s
}

func parseSMBIOS(b []byte) hardware {
	var hw hardware
	for len(b) >= 4 {
		kind, size := b[0], int(b[1])
		if size < 4 || size > len(b) || kind == 127 {
			break
		}
		data, rest := b[:size], b[size:]
		var texts []string
		for {
			end := strings.IndexByte(string(rest), 0)
			if end < 0 {
				return hw
			}
			if end == 0 {
				rest = rest[1:]
				break
			}
			texts = append(texts, string(rest[:end]))
			rest = rest[end+1:]
		}
		if len(texts) == 0 { // a structure without texts still ends with two zero bytes
			if len(rest) == 0 || rest[0] != 0 {
				return hw
			}
			rest = rest[1:]
		}
		text := func(at int) string {
			if at >= size || data[at] == 0 || int(data[at]) > len(texts) {
				return ""
			}
			return real(strings.ToValidUTF8(texts[data[at]-1], ""))
		}
		switch kind {
		case 1:
			hw.manufacturer, hw.model, hw.serial = text(4), text(5), text(7)
			if size >= 24 {
				hw.uuid = realUUID(data[8:24])
			}
		case 3:
			if size > 5 && hw.chassis == 0 {
				hw.chassis = data[5] & 0x7f
			}
		case 17:
			if n := moduleBytes(data); n > 0 {
				m := memoryModule{Slot: text(16), Bytes: n, Manufacturer: text(23), PartNumber: text(26)}
				if m.Slot == "" {
					m.Slot = text(17)
				}
				hw.memoryModules = append(hw.memoryModules, m)
			}
		}
		b = rest
	}
	return hw
}

func moduleBytes(data []byte) uint64 {
	if len(data) < 14 {
		return 0
	}
	n := uint64(binary.LittleEndian.Uint16(data[12:]))
	switch {
	case n == 0 || n == 0xffff:
		return 0
	case n == 0x7fff && len(data) >= 32:
		return uint64(binary.LittleEndian.Uint32(data[28:])&0x7fffffff) << 20
	case n&0x8000 != 0:
		return (n & 0x7fff) << 10
	}
	return n << 20
}

func realUUID(b []byte) string {
	same := true
	for _, x := range b {
		same = same && x == b[0]
	}
	// 03000200-0400-0500-0006-000700080009 is a well-known placeholder shared by many cheap boards.
	s := hex.EncodeToString(b)
	if same || s == "00020003000400050006000700080009" || s == "03000200040005000006000700080009" {
		return ""
	}
	return s
}

func (h hardware) laptop() bool {
	switch h.chassis {
	case 8, 9, 10, 11, 14, 30, 31, 32:
		return true
	}
	return false
}
