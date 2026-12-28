package derpwire

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"time"
)

const (
	// standInLife is how long the last word of the stand-in counts when it says nothing more: it may be starting again.
	standInLife = time.Minute
	// longestGrant is the longest a grant lasts, and some room for clocks that differ.
	longestGrant = time.Hour + time.Minute
)

// StandInKeys is what the stand-in on this computer tells its relay. Keys may use the relay until NotAfter, Closed may not
// any more.
type StandInKeys struct {
	Keys     []string `json:"keys"`
	Closed   []string `json:"closed"`
	NotAfter int64    `json:"not_after"`
}

// standIn is the second list. It counts only while home is silent, and only between home's lists: what home left out of its
// last one stays out. All but endpoint and client is under AdmissionCache.mu.
type standIn struct {
	endpoint string
	client   *http.Client

	keys     map[[32]byte]bool
	received moment
	notAfter time.Time
	inUse    bool // somebody may be connected on the word of the stand-in alone

	// Closed by the stand-in, until home gives a list again. It outlives the grant, since it only takes away.
	closed map[[32]byte]bool
	// The last list of home, kept after its end; nil before the first.
	last map[[32]byte]bool
	// Home refused this relay. Silence after that opens nothing.
	refused bool
}

// UseStandIn adds the list of a stand-in on this computer. Call it before Run.
func (c *AdmissionCache) UseStandIn(endpoint string) error {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "http" || u.User != nil {
		return errors.New("DERP: the stand-in is an http address of this computer")
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err != nil || !ip.IsLoopback() {
		return errors.New("DERP: the stand-in has to be on this computer (127.0.0.1)")
	}
	c.standIn.endpoint = endpoint
	c.standIn.client = &http.Client{
		// No proxy: the question must not leave this computer.
		Transport:     &http.Transport{DialContext: (&net.Dialer{Timeout: 2 * time.Second}).DialContext, MaxIdleConns: 1, IdleConnTimeout: 30 * time.Second},
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return nil
}

// named reports whether the list of the stand-in counts now. Call it with the lock held.
func (c *AdmissionCache) named(now moment) bool {
	s := &c.standIn
	return c.silent && !s.refused && s.keys != nil && now.wall.Before(s.notAfter) && now.since(s.received) < standInLife
}

func (s *standIn) allows(k [32]byte) bool {
	return s.keys[k] && !s.closed[k] && (s.last == nil || s.last[k])
}

// covers reports whether everybody of an old list may stay.
func (s *standIn) covers(list map[[32]byte]bool) bool {
	for k := range list {
		if !s.closed[k] && !s.allows(k) {
			return false
		}
	}
	return true
}

// askStandIn asks for the second list while home is silent, and forgets it when home is not.
func (c *AdmissionCache) askStandIn(ctx context.Context, silent bool) {
	s := &c.standIn
	if !silent {
		c.mu.Lock()
		s.keys = nil
		c.mu.Unlock()
		return // Expire closes the sessions when nothing else admits them
	}
	answer, err := s.ask(ctx)
	var refused errStandInSaysNo
	if err != nil && !errors.As(err, &refused) {
		return // what it said last lives on for a minute
	}
	c.mu.Lock()
	if err != nil {
		s.keys = nil
		c.mu.Unlock()
		return
	}
	now := c.now()
	if answer.notAfter.After(now.wall.Add(longestGrant)) {
		s.keys = nil
		c.mu.Unlock()
		return
	}
	// Somebody who may be connected now and may not any more.
	lost := false
	homeLives, before := c.live(now), c.named(now)
	for k := range answer.closed {
		if !s.closed[k] && (homeLives && c.keys[k] || before && s.allows(k)) {
			lost = true
		}
		if s.closed == nil {
			s.closed = map[[32]byte]bool{}
		}
		s.closed[k] = true
	}
	if before && !homeLives {
		for k := range s.keys {
			lost = lost || !answer.keys[k]
		}
	}
	s.keys, s.received, s.notAfter = answer.keys, now, answer.notAfter
	begins := !before && c.named(now)
	s.inUse = s.inUse || !homeLives && c.named(now)
	c.mu.Unlock()
	if begins {
		c.logf("the stand-in names %d device(s) for as long as home is silent", len(answer.keys))
	}
	if lost && c.onInvalidate != nil {
		c.onInvalidate()
	}
}

type standInAnswer struct {
	keys, closed map[[32]byte]bool
	notAfter     time.Time
}

type errStandInSaysNo int

func (e errStandInSaysNo) Error() string { return fmt.Sprintf("the stand-in says no: HTTP %d", int(e)) }

// ask returns errStandInSaysNo for any answer that is not a list.
func (s *standIn) ask(ctx context.Context) (a standInAnswer, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.endpoint, nil)
	if err != nil {
		return a, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return a, err
	}
	defer resp.Body.Close()
	no := errStandInSaysNo(resp.StatusCode)
	if resp.StatusCode != http.StatusOK {
		return a, no
	}
	var body StandInKeys
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&body); err != nil {
		return a, no
	}
	a.notAfter = time.Unix(body.NotAfter, 0)
	if a.keys, err = keySet(body.Keys); err != nil {
		return a, no
	}
	if a.closed, err = keySet(body.Closed); err != nil {
		return a, no
	}
	return a, nil
}

func keySet(list []string) (map[[32]byte]bool, error) {
	keys := make(map[[32]byte]bool, len(list))
	for _, s := range list {
		raw, err := hex.DecodeString(s)
		if err != nil || len(raw) != 32 {
			return nil, errors.New("DERP admission: invalid key")
		}
		keys[[32]byte(raw)] = true
	}
	return keys, nil
}

// homeAnswered starts anew with a list of home, and reports whether somebody loses a connection by it.
func (s *standIn) homeAnswered(list map[[32]byte]bool) (lost bool) {
	if s.inUse {
		for k := range s.keys {
			lost = lost || s.allows(k) && !list[k]
		}
	}
	s.keys, s.closed, s.inUse, s.refused = nil, nil, false, false
	s.last = list
	return lost
}

// homeRefused ends the second list with the first.
func (s *standIn) homeRefused() (lost bool) {
	lost = s.inUse
	s.keys, s.inUse, s.refused = nil, false, true
	return lost
}
