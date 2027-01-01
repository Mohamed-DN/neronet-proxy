package meshnode

import (
	"context"
	"log"
	"regexp"
	"slices"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/dataplane"
)

// SplitDNSCapability tells the control plane that this node can ask a resolver of its home for the names of some endings,
// and nobody else for them (ADR 0105).
const SplitDNSCapability = "split-dns-v1"

// splitEnding is an ending in small letters. The names of addresses are none: asked backwards, they list a home.
var (
	splitEnding = regexp.MustCompile(`^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
	backwards   = regexp.MustCompile(`(?:^|\.)arpa$`)
)

type splitDNS struct {
	wake chan struct{}

	mu      sync.Mutex
	home    *dataplane.HomeNames
	refused bool
}

func newSplitDNS() *splitDNS { return &splitDNS{wake: make(chan struct{}, 1)} }

// now is what the resolver works with at this moment, nil for nothing.
func (s *splitDNS) now() *dataplane.HomeNames {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.home
}

func isSplitEnding(name string) bool {
	return len(name) <= 253 && splitEnding.MatchString(name) && (!backwards.MatchString(name) || name == "home.arpa")
}

// set takes what a new document says.
func (s *splitDNS) set(wanted *control.SplitDNS) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	was := s.home
	s.home, s.refused = nil, false
	if wanted == nil {
		return
	}
	at, ok := homeResolver(wanted.Resolver)
	if !ok || len(wanted.Domains) == 0 || slices.ContainsFunc(wanted.Domains, func(name string) bool { return !isSplitEnding(name) }) {
		s.refused = true
		log.Printf("[SOVEREIGN-NODE] Split DNS: %q for %q is not used: the resolver must be an address of a home network", wanted.Resolver, wanted.Domains)
		return
	}
	s.home = &dataplane.HomeNames{Endings: slices.Clone(wanted.Domains)}
	// What is known of a resolver stays as long as it is the same one.
	if was != nil && was.At.Addr == at && was.At.Ask == wanted.Domains[0] {
		s.home.At = was.At
		return
	}
	s.home.At = &dataplane.OwnFilter{Addr: at, Ask: wanted.Domains[0]}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// report is what the heartbeat says, nil when no names go to the home.
func (s *splitDNS) report() *control.SplitDNSState {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.refused {
		return &control.SplitDNSState{State: "refused"}
	}
	if s.home == nil {
		return nil
	}
	state := "silent"
	if answers, known := s.home.At.Answers(); !known {
		state = "loading"
	} else if answers {
		state = "on"
	}
	return &control.SplitDNSState{State: state}
}

// run asks the resolver now and then whether it answers, until ctx ends.
func (s *splitDNS) run(ctx context.Context) {
	probe := time.NewTicker(filterProbeGap)
	defer probe.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-probe.C:
		}
		if home := s.now(); home != nil {
			home.At.Probe(ctx)
		}
	}
}
