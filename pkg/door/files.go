package door

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"sync/atomic"
	"time"
)

// listLimit is far more than a list of pages needs.
const listLimit = 4 << 20

// Files keeps a door in step with the files it is run from: the certificate, its key, and the list of services.
type Files struct {
	Certificate, Key, Services string
	// Own is a directory in which the door keeps a certificate for a key it made itself, in place of the first two. Offers
	// is the file in which the node says for which name, and brings what was signed (Offer).
	Own, Offers string
	// Links is the list of links (link.go).
	Links string
	Logf  func(format string, args ...any)

	current atomic.Pointer[tls.Certificate]
	request atomic.Pointer[Request]
	own     *ownCertificate
	seen    [4][]byte
}

// Load reads the files, and must work once before the door opens. Services that may not be served are said in the log and
// stop nothing else.
func (f *Files) Load(d *Door) error {
	if f.Own != "" {
		f.own = &ownCertificate{dir: f.Own, offers: f.Offers}
		kept, err := f.own.load()
		if err != nil {
			// The next one takes its place.
			f.Logf("the certificate that was kept cannot be used: %v", err)
		}
		if kept != nil {
			f.own.now = kept
			f.current.Store(kept)
		}
	}
	// Without a certificate of its own a door still opens: it gets one while it runs.
	if _, err := f.loadCertificate(); err != nil {
		if f.own == nil {
			return err
		}
		f.Logf("no new certificate: %v", err)
	}
	_, err := f.loadServices(d)
	if links := f.loadLinks(d); links != nil {
		f.Logf("no link works: %v", links)
	}
	return err
}

// Get is for Config.Certificate.
func (f *Files) Get() (*tls.Certificate, error) {
	if c := f.current.Load(); c != nil {
		return c, nil
	}
	return nil, errors.New("no certificate was read yet")
}

// Request is for Config.Request. It answers with nil while nobody gets certificates for the door.
func (f *Files) Request() *Request { return f.request.Load() }

// Follow looks at the files again and again until ctx ends. What it cannot read or use changes nothing: the door goes on
// with what it had.
func (f *Files) Follow(ctx context.Context, d *Door, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	var last string
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		renewed, first := f.loadCertificate()
		changed, second := f.loadServices(d)
		third := f.loadLinks(d)
		d.endLinks()
		if renewed {
			f.Logf("the certificate was renewed and is good until %s", f.current.Load().Leaf.NotAfter.UTC().Format(time.DateOnly))
		}
		if changed {
			f.Logf("the list of services changed")
		}
		now := ""
		if err := errors.Join(first, second, third); err != nil {
			now = err.Error()
		}
		if now != "" && now != last {
			f.Logf("the door goes on with what it had: %s", now)
		}
		last = now
	}
}

func (f *Files) loadCertificate() (bool, error) {
	if f.own != nil {
		fresh, request, err := f.own.step()
		if fresh != nil {
			f.current.Store(fresh)
		}
		f.request.Store(request)
		return fresh != nil, err
	}
	certificate, err := read(f.Certificate)
	if err != nil {
		return false, err
	}
	key, err := read(f.Key)
	if err != nil {
		return false, err
	}
	if bytes.Equal(certificate, f.seen[0]) && bytes.Equal(key, f.seen[1]) {
		return false, nil
	}
	pair, err := tls.X509KeyPair(certificate, key)
	if err != nil {
		// Also while the two files are being replaced one after the other.
		return false, fmt.Errorf("certificate %s: %w", f.Certificate, err)
	}
	if time.Now().After(pair.Leaf.NotAfter) {
		return false, fmt.Errorf("certificate %s ended on %s", f.Certificate, pair.Leaf.NotAfter.UTC().Format(time.DateOnly))
	}
	f.current.Store(&pair)
	f.seen[0], f.seen[1] = certificate, key
	return true, nil
}

func (f *Files) loadServices(d *Door) (bool, error) {
	list, err := read(f.Services)
	if err != nil {
		return false, err
	}
	if f.seen[2] != nil && bytes.Equal(list, f.seen[2]) {
		return false, nil
	}
	var services []Service
	strict := json.NewDecoder(bytes.NewReader(list))
	strict.DisallowUnknownFields()
	if err := strict.Decode(&services); err != nil {
		return false, fmt.Errorf("services %s: %w", f.Services, err)
	}
	f.seen[2] = list
	if err := d.SetServices(services); err != nil {
		f.Logf("left out: %v", err)
	}
	return true, nil
}

// loadLinks is stricter than the rest: a list that cannot be read is an empty one. A door that went on with what it had
// could let somebody in whose link was taken back.
func (f *Files) loadLinks(d *Door) error {
	if f.Links == "" {
		return nil
	}
	list, err := read(f.Links)
	if errors.Is(err, fs.ErrNotExist) {
		list, err = []byte("[]"), nil // of a node from before links
	}
	if err == nil && f.seen[3] != nil && bytes.Equal(list, f.seen[3]) {
		return nil
	}
	var links []Link
	if err == nil {
		strict := json.NewDecoder(bytes.NewReader(list))
		strict.DisallowUnknownFields()
		if err = strict.Decode(&links); err != nil {
			err = fmt.Errorf("links %s: %w", f.Links, err)
			links = nil
		}
	}
	if err != nil {
		f.seen[3] = nil
		_ = d.SetLinks(nil)
		return err
	}
	f.seen[3] = list
	if err := d.SetLinks(links); err != nil {
		f.Logf("left out: %v", err)
	}
	return nil
}

func read(path string) ([]byte, error) {
	file, err := os.Open(path) //nolint:gosec // the operator names it
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	b, err := io.ReadAll(io.LimitReader(file, listLimit+1))
	if err == nil && len(b) > listLimit {
		err = fmt.Errorf("%s is too long", path)
	}
	return b, err
}
