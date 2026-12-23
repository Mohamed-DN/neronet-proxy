package desk

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// owners remembers on this computer from which devices its owners come in without the question. Whose device is whose is
// what the console says, and it could give any device to an owner; so the first visit of each one takes a yes here.
type owners struct {
	path string

	mu   sync.Mutex
	keys map[string][]string // public keys by account id
}

func openOwners(path string) (*owners, error) {
	o := &owners{path: path, keys: make(map[string][]string)}
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return o, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &o.keys); err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	if o.keys == nil { // the file says "null"
		o.keys = make(map[string][]string)
	}
	return o, nil
}

func (o *owners) knows(c Caller) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Contains(o.keys[c.Person], c.Key)
}

func (o *owners) remember(c Caller) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	if slices.Contains(o.keys[c.Person], c.Key) {
		return nil
	}
	o.keys[c.Person] = append(o.keys[c.Person], c.Key)
	raw, err := json.MarshalIndent(o.keys, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(o.path), 0o700); err != nil {
		return err
	}
	// Renamed into place: half a file would keep the program from starting.
	next := o.path + ".new"
	if err := os.WriteFile(next, append(raw, '\n'), 0o600); err != nil {
		return err
	}
	return os.Rename(next, o.path)
}
