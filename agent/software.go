package main

import (
	"cmp"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"strings"
	"time"
)

// software is an installed program, with its maker, or a service, with its file.
type software struct {
	Name    string `json:"name"`
	Version string `json:"version,omitempty"`
	Origin  string `json:"origin,omitempty"`
}

const listsAgainAfter = 24 * time.Hour

// softwareLists are sent only when they changed, and once a day. nil means not known and is not sent.
type softwareLists struct {
	programs, services []software
}

func (l softwareLists) sum() [32]byte {
	raw, _ := json.Marshal([][]software{l.programs, l.services})
	return sha256.Sum256(raw)
}

// tidy sorts the list, drops repeats and keeps texts within the console's limits.
func tidy(list []software) []software {
	for i, s := range list {
		clean := func(s string, n int) string { return strings.TrimSpace(shorten(strings.ToValidUTF8(s, ""), n)) }
		list[i] = software{clean(s.Name, 250), clean(s.Version, 80), clean(s.Origin, 400)}
	}
	list = slices.DeleteFunc(list, func(s software) bool { return s.Name == "" })
	slices.SortFunc(list, func(a, b software) int {
		return cmp.Or(strings.Compare(a.Name, b.Name), strings.Compare(a.Version, b.Version), strings.Compare(a.Origin, b.Origin))
	})
	list = slices.Compact(list)
	return list[:min(len(list), 3000)]
}
