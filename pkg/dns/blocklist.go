package dns

import (
	"bufio"
	"errors"
	"hash/maphash"
	"io"
	"slices"
	"strings"
)

// The names a gateway does not answer (ADR 0072): advertising, trackers and dangerous sites, from public lists the
// control plane fetched. An entry stands for itself and for every name below it.

// MaxBlockedNames bounds what one Blocklist holds: 8 bytes each, so 24 MiB at most.
const MaxBlockedNames = 3_000_000

// maxListLine is longer than any name; a list with a longer line is not a list of names.
const maxListLine = 1024

// ErrTooManyNames means that the lists together hold more than MaxBlockedNames.
var ErrTooManyNames = errors.New("dns: too many blocked names")

// Blocklist answers whether a name is blocked. It holds a 64 bit hash of each entry, not the names: half a million
// entries take 4 MiB, and the chance that a name that is on no list shares the hash of one is below 1 in 10^12. The seed is new for
// each Blocklist, so nobody can look for such a name in advance.
//
// A Blocklist does not change once built, and any number of goroutines may ask it.
type Blocklist struct {
	seed    maphash.Seed
	entries []uint64
	allowed map[string]bool
}

// BlocklistBuilder collects entries for one Blocklist.
type BlocklistBuilder struct{ list Blocklist }

// NewBlocklistBuilder starts a list. The names in allowed, and the names below them, are never blocked, whatever the
// lists say.
func NewBlocklistBuilder(allowed []string) *BlocklistBuilder {
	b := &BlocklistBuilder{Blocklist{seed: maphash.MakeSeed(), allowed: make(map[string]bool, len(allowed))}}
	for _, name := range allowed {
		if name = plainName(name); name != "" {
			b.list.allowed[name] = true
		}
	}
	return b
}

// Add reads one list: a name on each line, empty lines and lines that start with # left out. It returns how many
// entries it took. A line that is no name with at least two labels is passed over: an entry such as "com" would take a
// whole ending away.
func (b *BlocklistBuilder) Add(r io.Reader) (int, error) {
	lines := bufio.NewScanner(r)
	lines.Buffer(make([]byte, 0, maxListLine), maxListLine)
	taken := 0
	for lines.Scan() {
		line := strings.TrimSpace(lines.Text())
		if line == "" || line[0] == '#' {
			continue
		}
		name := plainName(line)
		if !strings.Contains(name, ".") || !isHostname(name) {
			continue
		}
		if len(b.list.entries) >= MaxBlockedNames {
			return taken, ErrTooManyNames
		}
		b.list.entries = append(b.list.entries, maphash.String(b.list.seed, name))
		taken++
	}
	return taken, lines.Err()
}

// Build returns the list. The builder must not be used after it.
func (b *BlocklistBuilder) Build() *Blocklist {
	slices.Sort(b.list.entries)
	b.list.entries = slices.Clip(slices.Compact(b.list.entries))
	return &b.list
}

// WithAllowed is the same list with other exceptions.
func (l *Blocklist) WithAllowed(allowed []string) *Blocklist {
	other := NewBlocklistBuilder(allowed).list
	if l != nil {
		other.seed, other.entries = l.seed, l.entries
	}
	return &other
}

// Len is the number of different entries.
func (l *Blocklist) Len() int {
	if l == nil {
		return 0
	}
	return len(l.entries)
}

// Allows says whether an administrator made an exception for the name or for one above it.
func (l *Blocklist) Allows(name string) bool {
	if l == nil {
		return false
	}
	return eachParent(plainName(name), func(n string) bool { return l.allowed[n] })
}

// Blocks says whether the name, or one above it, is on a list and has no exception.
func (l *Blocklist) Blocks(name string) bool {
	if l == nil || len(l.entries) == 0 {
		return false
	}
	name = plainName(name)
	on := eachParent(name, func(n string) bool {
		_, found := slices.BinarySearch(l.entries, maphash.String(l.seed, n))
		return found
	})
	return on && !l.Allows(name)
}

// eachParent asks about the name and then each name above it, down to two labels, until one is true.
func eachParent(name string, is func(string) bool) bool {
	for strings.Contains(name, ".") {
		if is(name) {
			return true
		}
		_, name, _ = strings.Cut(name, ".")
	}
	return false
}

// plainName is a name as the lists write it: small letters, no dot at the end.
func plainName(name string) string {
	return strings.ToLower(strings.TrimSuffix(strings.TrimSpace(name), "."))
}

func isHostname(name string) bool {
	if len(name) > 253 {
		return false
	}
	for label := range strings.SplitSeq(name, ".") {
		if label == "" || len(label) > 63 {
			return false
		}
		for i := range len(label) {
			c := label[i]
			if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' && c != '_' {
				return false
			}
		}
	}
	return true
}
