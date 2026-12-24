package desk

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// owners remembers on this computer from which devices its owners come in without the question. Whose device is whose is
// what the console says, and it could give any device to an owner; so the first visit of each one takes a yes here.
//
// The file is read each time, so that deleting it, or a line of it, counts at once.
type owners struct {
	path string
	mu   sync.Mutex
}

// read gives the public keys by account id. No file means that nobody is remembered.
func (o *owners) read() (map[string][]string, error) {
	keys := make(map[string][]string)
	file, err := os.OpenFile(o.path, os.O_RDONLY|asItIs, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return keys, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat() // of what was opened, whatever the path leads to by now
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !mine(info) {
		return nil, fmt.Errorf("%s is not a file that belongs to this account alone: delete it, and each device is asked about again", o.path)
	}
	raw, err := io.ReadAll(file)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &keys); err != nil {
		return nil, fmt.Errorf("%s: %w", o.path, err)
	}
	if keys == nil { // the file says "null"
		keys = make(map[string][]string)
	}
	return keys, nil
}

func (o *owners) knows(c Caller) (bool, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	keys, err := o.read()
	return err == nil && slices.Contains(keys[c.Person], c.Key), err
}

func (o *owners) remember(c Caller) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	keys, err := o.read()
	if err != nil || slices.Contains(keys[c.Person], c.Key) {
		return err
	}
	keys[c.Person] = append(keys[c.Person], c.Key)
	raw, err := json.MarshalIndent(keys, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(o.path), 0o700); err != nil {
		return err
	}
	// Renamed into place: half a file would keep the program from starting.
	next, err := os.CreateTemp(filepath.Dir(o.path), ".owner-devices-") // for this account only
	if err != nil {
		return err
	}
	defer os.Remove(next.Name())
	_, err = next.Write(append(raw, '\n'))
	if err := errors.Join(err, next.Close()); err != nil {
		return err
	}
	return os.Rename(next.Name(), o.path)
}
