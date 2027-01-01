package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

const (
	boxesKept = 3
	// listsKept is how long a list of an earlier survival is kept: home may still ask for it after it was loaded from a backup.
	listsKept = 90 * 24 * time.Hour
)

// closings is what was closed under one number of the judge.
type closings struct {
	Number  uint64          `json:"number"`
	Entries []standin.Entry `json:"entries"` // n = 1, 2, 3 without a gap
	Began   int64           `json:"began"`
	Stopped bool            `json:"stopped"` // ended for good, under this number nothing begins again
	// Grant is the judge's proof for the number, the one of kind people if there was one. Home asks for it with the list.
	Grant *standin.Envelope `json:"grant"`
	Kind  standin.Kind      `json:"kind"`
}

func (c closings) last() uint64 { return uint64(len(c.Entries)) }

func (c closings) list() *standin.List {
	return &standin.List{Number: c.Number, Last: c.last(), Entries: append([]standin.Entry{}, c.Entries...), Complete: true}
}

// memory is what has to survive a power cut, and all this program writes besides its key and the boxes.
type memory struct {
	Home  uint64     `json:"home"`  // the highest number that belonged to home
	Lists []closings `json:"lists"` // by number, rising
	Used  []usedCode `json:"used"`
	// People is the last number under which codes could be used, PeopleBefore the one before it.
	People       uint64 `json:"people"`
	PeopleBefore uint64 `json:"people_before"`
	// SheetBox is the SHA-256 of the box whose codes still count in the next survival: home has said nothing since they first
	// could be used, so it has not forgotten them. Empty once it did.
	SheetBox string `json:"sheet_box,omitempty"`
	Counter  int64  `json:"counter"` // of home's requests, written now and then
}

type usedCode struct {
	SHA256 string `json:"sha256"`
	Person string `json:"person"`
	At     int64  `json:"at"`
}

// newest is the list of the last survival, or an empty one.
func (m memory) newest() closings {
	if len(m.Lists) == 0 {
		return closings{}
	}
	return m.Lists[len(m.Lists)-1]
}

// of is the list of one number, or an empty one.
func (m memory) of(number uint64) closings {
	for _, l := range m.Lists {
		if l.Number == number {
			return l
		}
	}
	return closings{Number: number}
}

func (m memory) used(hash string) bool {
	return slices.ContainsFunc(m.Used, func(u usedCode) bool { return u.SHA256 == hash })
}

type store struct {
	dir   string
	write func(path string, data []byte, mode os.FileMode) error // durable.Write, but for tests
}

func newStore(dir string) *store { return &store{dir: dir, write: durable.Write} }

func (s *store) memoryPath() string { return filepath.Join(s.dir, "memory.json") }

func (s *store) load() (m memory, err error) {
	raw, err := os.ReadFile(s.memoryPath())
	if errors.Is(err, fs.ErrNotExist) {
		return memory{}, nil
	}
	if err != nil {
		return m, err
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("%s cannot be read, and what was closed is in it: %w", s.memoryPath(), err)
	}
	for i, l := range m.Lists {
		if i > 0 && l.Number <= m.Lists[i-1].Number {
			return m, fmt.Errorf("%s: its numbers do not rise", s.memoryPath())
		}
		for j, e := range l.Entries {
			if e.N != uint64(j+1) {
				return m, fmt.Errorf("%s: list %d is not complete", s.memoryPath(), l.Number)
			}
		}
	}
	return m, nil
}

func (s *store) save(m memory) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return s.write(s.memoryPath(), raw, 0o600)
}

// boxes are the numbers of the boxes on the disk, the newest first.
func (s *store) boxes() ([]uint64, error) {
	files, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	var numbers []uint64
	for _, f := range files {
		digits, ok := strings.CutPrefix(f.Name(), "box-")
		digits, json := strings.CutSuffix(digits, ".json")
		if n, err := strconv.ParseUint(digits, 10, 64); ok && json && err == nil && n > 0 {
			numbers = append(numbers, n)
		}
	}
	slices.Sort(numbers)
	slices.Reverse(numbers)
	return numbers, nil
}

func (s *store) boxPath(number uint64) string {
	return filepath.Join(s.dir, fmt.Sprintf("box-%d.json", number))
}

func (s *store) readBox(number uint64) ([]byte, error) { return os.ReadFile(s.boxPath(number)) }

// putBox keeps a box and the two before it, or it alone.
func (s *store) putBox(number uint64, raw []byte, alone bool) error {
	if err := s.write(s.boxPath(number), raw, 0o600); err != nil {
		return err
	}
	return s.dropBoxes(alone)
}

// clean removes what an interrupted write left behind. Only for the start: later it would take away what is being written.
func (s *store) clean() error {
	left, err := filepath.Glob(filepath.Join(s.dir, ".new-*"))
	if err != nil {
		return err
	}
	return s.remove(left)
}

// dropBoxes removes all but the newest boxes.
func (s *store) dropBoxes(alone bool) error {
	numbers, err := s.boxes()
	if err != nil {
		return err
	}
	keep := boxesKept
	if alone {
		keep = 1
	}
	var left []string
	for i, n := range numbers {
		if i >= keep {
			left = append(left, s.boxPath(n))
		}
	}
	return s.remove(left)
}

func (s *store) remove(left []string) (err error) {
	if len(left) == 0 {
		return nil
	}
	for _, path := range left {
		err = errors.Join(err, os.Remove(path))
	}
	// The removal has to survive a power cut as well: home says "erased" on our word.
	d, openErr := os.Open(s.dir)
	if openErr != nil {
		return errors.Join(err, openErr)
	}
	return errors.Join(err, d.Sync(), d.Close())
}
