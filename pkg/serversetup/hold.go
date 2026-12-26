package serversetup

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// ErrOpenAlready says that this program is open already for the same folder.
var ErrOpenAlready = errors.New("this program is open already")

const (
	holdFile = "guide.lock"
	pageFile = "guide.address"
)

// Hold is the right to look after the server in a folder. Two programs that did it together would work against each other: the
// second would take an update of the first for one that was cut, and undo it. The system takes it back when the program ends,
// however it ends.
type Hold struct {
	dir  string
	file *os.File
}

// Take takes the folder, or answers ErrOpenAlready.
func Take(dir string) (*Hold, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(dir, holdFile), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := lock(f); err != nil {
		_ = f.Close()
		return nil, err
	}
	_ = os.Remove(filepath.Join(dir, pageFile)) // of a program that did not end well
	return &Hold{dir, f}, nil
}

// Tell writes down where the guide is, for somebody who closed its page and opens the program again. The address holds the
// key of the guide, and only this account reads the file.
func (h *Hold) Tell(address string) error {
	return durable.Write(filepath.Join(h.dir, pageFile), []byte(address), 0o600)
}

// Release gives the folder to another program.
func (h *Hold) Release() {
	_ = os.Remove(filepath.Join(h.dir, pageFile))
	_ = h.file.Close()
}

// OpenAt is where the guide of the program that is open already can be found, or nothing.
func OpenAt(dir string) string {
	b, _ := os.ReadFile(filepath.Join(dir, pageFile))
	return strings.TrimSpace(string(b))
}

// Rest ends the tasks of this installer for good, before another program takes over. It refuses while one runs.
func (i *Installer) Rest() error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.busy {
		return &Problem{Code: "busy"}
	}
	i.busy = true
	return nil
}

// Resume is for when the other program did not start.
func (i *Installer) Resume() {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.busy = false
}
