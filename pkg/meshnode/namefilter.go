package meshnode

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
	"github.com/sovereign/proxy/v4/pkg/dns"
)

// The filter for names (ADR 0072), the node's side: it fetches the lists the control plane names, keeps them beside the
// stored netmap, and gives the resolver what it filters with. The lists come from the control plane and from nowhere else, so
// that whoever publishes them learns nothing of this node.
//
// It lets everything through until a list is there: a name that is not blocked costs little, a home without names a lot.

// NameFilterCapability tells the control plane that this node can filter names.
const NameFilterCapability = "name-filter-v1"

const (
	nameListDir = "name-lists"
	// maxNameListText bounds what a list may unpack to.
	maxNameListText = 128 << 20
	filterProbeGap  = time.Minute
	filterRetryMin  = 30 * time.Second
	filterRetryMax  = 30 * time.Minute
)

var nameListHash = regexp.MustCompile(`^[0-9a-f]{64}$`)

type nameFilter struct {
	dir   string
	fetch func(ctx context.Context, sha256 string) ([]byte, error)
	wake  chan struct{}

	mu      sync.Mutex
	wanted  *control.NameFilter
	inForce []string // the hashes that lists was built from
	lists   *dns.Blocklist
	own     *dataplane.OwnFilter
	state   string
}

func newNameFilter(dir string, fetch func(context.Context, string) ([]byte, error)) *nameFilter {
	return &nameFilter{dir: dir, fetch: fetch, wake: make(chan struct{}, 1)}
}

// now is what the resolver filters with at this moment.
func (n *nameFilter) now() dataplane.NameFilter {
	n.mu.Lock()
	defer n.mu.Unlock()
	return dataplane.NameFilter{Lists: n.lists, Own: n.own}
}

// report is what the heartbeat says, nil when there is nothing to filter with.
func (n *nameFilter) report() *control.NameFilterState {
	if n == nil {
		return nil
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.wanted == nil {
		return nil
	}
	if n.own != nil {
		switch answers, known := n.own.Answers(); {
		case !known:
			return &control.NameFilterState{State: "loading"}
		case answers:
			return &control.NameFilterState{State: "on"}
		}
		return &control.NameFilterState{State: "silent"}
	}
	return &control.NameFilterState{State: n.state, Entries: n.lists.Len()}
}

// homeResolver reads the address of a filter in the home. An address of this computer, of the mesh or of the Internet is
// none: the control plane must not be able to have the names of a home sent out of it.
func homeResolver(s string) (netip.AddrPort, bool) {
	at, err := netip.ParseAddrPort(s)
	return at, err == nil && at.Addr().Is4() && at.Addr().IsPrivate() && at.Port() != 0
}

// set takes the filter of a new document. What needs no list holds at once.
func (n *nameFilter) set(wanted *control.NameFilter) {
	if n == nil {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	n.wanted = wanted
	switch {
	case wanted == nil:
		n.lists, n.own, n.inForce, n.state = nil, nil, nil, ""
	case wanted.Resolver != "":
		n.lists, n.inForce, n.state = nil, nil, ""
		at, ok := homeResolver(wanted.Resolver)
		if !ok {
			n.own, n.state = nil, "refused"
			log.Printf("[SOVEREIGN-NODE] Name filter: %q is no address of a home network, not used", wanted.Resolver)
		} else if n.own == nil || n.own.Addr != at {
			n.own = &dataplane.OwnFilter{Addr: at}
		}
	default:
		n.own = nil
		if n.lists != nil {
			n.lists = n.lists.WithAllowed(wanted.Allowed)
		}
		if len(wanted.Lists) == 0 { // the control plane has none yet, and names it once it has
			n.lists, n.inForce, n.state = nil, nil, "loading"
		} else if n.state == "" || n.state == "refused" {
			n.state = "loading"
		}
	}
	select {
	case n.wake <- struct{}{}:
	default:
	}
}

// run fetches what set asked for, until ctx ends.
func (n *nameFilter) run(ctx context.Context) {
	probe := time.NewTicker(filterProbeGap)
	defer probe.Stop()
	retry := filterRetryMin
	var again <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-n.wake:
			retry = filterRetryMin
		case <-again:
		case <-probe.C:
			if own := n.now().Own; own != nil {
				own.Probe(ctx)
			}
			continue
		}
		again = nil
		if own := n.now().Own; own != nil {
			own.Probe(ctx)
		} else if err := n.load(ctx); err != nil && ctx.Err() == nil {
			log.Printf("[SOVEREIGN-NODE] Name filter: %v; trying again in %s", err, retry)
			again = time.After(retry)
			retry = min(2*retry, filterRetryMax)
		}
	}
}

// load builds the lists that are wanted. When one cannot be had, those in force stay.
func (n *nameFilter) load(ctx context.Context) error {
	n.mu.Lock()
	wanted := n.wanted
	none := wanted == nil || len(wanted.Lists) == 0
	done := none || n.lists != nil && slices.Equal(wanted.Lists, n.inForce)
	if done && n.lists != nil {
		n.state = "on"
	}
	n.mu.Unlock()
	if done {
		if none {
			n.forget(nil)
		}
		return nil
	}

	built, err := n.build(ctx, wanted)
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.wanted != wanted {
		return nil // set has woken run again
	}
	if err != nil {
		n.state = "failed"
		if n.lists != nil {
			n.state = "old"
		}
		return err
	}
	n.lists, n.inForce, n.state = built, slices.Clone(wanted.Lists), "on"
	n.forget(wanted.Lists)
	log.Printf("[SOVEREIGN-NODE] Name filter: %d names are not answered", built.Len())
	return nil
}

func (n *nameFilter) build(ctx context.Context, wanted *control.NameFilter) (*dns.Blocklist, error) {
	b := dns.NewBlocklistBuilder(wanted.Allowed)
	for _, hash := range wanted.Lists {
		if !nameListHash.MatchString(hash) {
			return nil, errors.New("the document names a list that is no hash")
		}
		path := filepath.Join(n.dir, hash+".gz")
		packed, err := os.ReadFile(path)
		if err == nil && checkNameList(packed, hash) == nil {
			if err := addNameList(b, packed); err != nil {
				return nil, err
			}
			continue
		}
		if packed, err = n.fetch(ctx, hash); err != nil {
			return nil, err
		}
		if err := checkNameList(packed, hash); err != nil {
			return nil, err
		}
		if err := addNameList(b, packed); err != nil {
			return nil, err
		}
		if err := keepNameList(path, packed); err != nil {
			// It is fetched again after a restart.
			log.Printf("[SOVEREIGN-NODE] Name filter: could not keep a list: %v", err)
		}
	}
	return b.Build(), nil
}

// unpackNameList hands the text of a list to read, and refuses one that is larger than any list.
func unpackNameList(packed []byte, read func(io.Reader) error) error {
	z, err := gzip.NewReader(bytes.NewReader(packed))
	if err != nil {
		return err
	}
	text := &io.LimitedReader{R: z, N: maxNameListText + 1}
	if err := read(text); err != nil {
		return err
	}
	if text.N == 0 {
		return errors.New("a list of names is too large")
	}
	return nil
}

func checkNameList(packed []byte, hash string) error {
	sum := sha256.New()
	if err := unpackNameList(packed, func(r io.Reader) error { _, err := io.Copy(sum, r); return err }); err != nil {
		return err
	}
	if got := hex.EncodeToString(sum.Sum(nil)); got != hash {
		return fmt.Errorf("a list of names is not the one asked for: %s instead of %s", got, hash)
	}
	return nil
}

func addNameList(b *dns.BlocklistBuilder, packed []byte) error {
	return unpackNameList(packed, func(r io.Reader) error { _, err := b.Add(r); return err })
}

func keepNameList(path string, packed []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "new-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(tmp.Name()) }() // gone already when all went well
	_, err = tmp.Write(packed)
	if err = errors.Join(err, tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

// forget removes the stored lists that are not in use any more.
func (n *nameFilter) forget(keep []string) {
	files, _ := os.ReadDir(n.dir)
	for _, f := range files {
		if name, is := strings.CutSuffix(f.Name(), ".gz"); is && nameListHash.MatchString(name) && !slices.Contains(keep, name) {
			_ = os.Remove(filepath.Join(n.dir, f.Name()))
		}
	}
}
