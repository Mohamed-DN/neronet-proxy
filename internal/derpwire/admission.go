package derpwire

import (
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// AdmissionSnapshot is service-only control-plane data, defined by the wire contract
// (control.RelayAdmissionSnapshot). Its two expiries are absolute: repeatedly failing to
// refresh cannot prolong the cached authority.
type AdmissionSnapshot = control.RelayAdmissionSnapshot

// maxSilence is the longest this relay lives on a list while the control plane is silent, whatever the list asks for.
const maxSilence = time.Hour

// SilenceHeader tells the control plane that is back for how many seconds the relay lived on the list it had.
const SilenceHeader = "X-Sovereign-Relay-Silence"

// errSilence marks a refresh that nobody answered, as opposed to one that was refused.
var errSilence = errors.New("DERP admission: the control plane is silent")

type AdmissionCache struct {
	mu              sync.RWMutex
	endpoint, token string
	client          *http.Client
	logf            func(format string, args ...any)
	now             func() moment
	keys            map[[32]byte]bool
	received        moment        // when the list came
	expires         time.Time     // its end by the clock of the control plane
	lifetime        time.Duration // its life while the control plane answers
	silence         time.Duration // its life while the control plane is silent
	silent          bool          // nobody answered the last refresh
	stretched       bool          // the list has outlived its ordinary life
	invalidated     bool
	onInvalidate    func()

	standIn standIn // names devices while home is silent; optional
}

// moment is one instant by two clocks: steady cannot be turned back, wall goes on while the machine sleeps.
type moment struct{ steady, wall time.Time }

func thisMoment() moment {
	now := time.Now()
	return moment{steady: now, wall: now.Round(0)}
}

// since is the longer of what the two clocks say.
func (m moment) since(earlier moment) time.Duration {
	return max(m.steady.Sub(earlier.steady), m.wall.Sub(earlier.wall))
}

func NewAdmissionCache(endpoint, token string, roots *tls.Config, onInvalidate func()) (*AdmissionCache, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || token == "" {
		return nil, errors.New("DERP: HTTPS admission endpoint and service credential required")
	}
	if roots != nil && roots.InsecureSkipVerify {
		return nil, errors.New("DERP: admission TLS verification required")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if roots != nil {
		transport.TLSClientConfig = roots.Clone()
	}
	return &AdmissionCache{endpoint: endpoint, token: token, client: &http.Client{Transport: transport, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, logf: func(string, ...any) {}, now: thisMoment, keys: map[[32]byte]bool{}, onInvalidate: onInvalidate}, nil
}

// LogTo says where the start and the end of a life on an old list are written. Call it before Run.
func (c *AdmissionCache) LogTo(logf func(format string, args ...any)) { c.logf = logf }

func (c *AdmissionCache) Allows(k [32]byte) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	now := c.now()
	if c.live(now) {
		return c.keys[k] && !c.standIn.closed[k]
	}
	return c.named(now) && c.standIn.allows(k)
}

// Valid reports whether the cache holds an unexpired snapshot, i.e. whether the relay
// can admit anyone at all.
func (c *AdmissionCache) Valid() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	now := c.now()
	return !c.invalidated && c.live(now) || c.named(now)
}

// live reports whether the list still counts. Call it with the lock held.
func (c *AdmissionCache) live(now moment) bool {
	return c.fresh(now) || c.silent && now.since(c.received) < c.silence
}

func (c *AdmissionCache) fresh(now moment) bool {
	return now.wall.Before(c.expires) && now.since(c.received) < c.lifetime
}

// Refresh asks for a new list. Only silence lets the old one live longer; an answer that refuses this relay ends it at once.
func (c *AdmissionCache) Refresh(ctx context.Context) error {
	err := c.refresh(ctx)
	c.mu.Lock()
	c.silent = errors.Is(err, errSilence)
	silent := c.silent
	c.mu.Unlock()
	if c.standIn.client != nil {
		c.askStandIn(ctx, silent)
	}
	return err
}

func (c *AdmissionCache) refresh(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if old := c.onOldList(); old > 0 {
		req.Header.Set(SilenceHeader, strconv.Itoa(int(old.Seconds())))
	}
	resp, err := c.client.Do(req)
	if err != nil {
		// Somebody answered, but not with a certificate this relay trusts.
		var untrusted *tls.CertificateVerificationError
		if errors.As(err, &untrusted) {
			return err
		}
		return fmt.Errorf("%w: %w", errSilence, err)
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound:
		c.refused()
		return fmt.Errorf("DERP admission: refused, HTTP %d", resp.StatusCode)
	case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return fmt.Errorf("%w: HTTP %d", errSilence, resp.StatusCode)
	default:
		return fmt.Errorf("DERP admission: HTTP %d", resp.StatusCode)
	}
	var snapshot AdmissionSnapshot
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&snapshot); err != nil {
		return err
	}
	now := c.now()
	generated := time.Unix(snapshot.GeneratedAtUnix, 0)
	if snapshot.MaxStalenessSeconds <= 0 || snapshot.MaxStalenessSeconds > 86400 || snapshot.MaxSilenceSeconds < 0 || generated.After(now.wall.Add(30*time.Second)) {
		return errors.New("DERP admission: invalid authority lifetime")
	}
	expires := generated.Add(time.Duration(snapshot.MaxStalenessSeconds) * time.Second)
	if !expires.After(now.wall) {
		return errors.New("DERP admission: expired snapshot")
	}
	keys := make(map[[32]byte]bool, len(snapshot.Keys))
	for _, s := range snapshot.Keys {
		raw, err := hex.DecodeString(s)
		if err != nil || len(raw) != 32 {
			return errors.New("DERP admission: invalid key")
		}
		var k [32]byte
		copy(k[:], raw)
		keys[k] = true
	}
	c.mu.Lock()
	revoked := false
	for k := range c.keys {
		if !keys[k] {
			revoked = true
			break
		}
	}
	revoked = c.standIn.homeAnswered(keys) || revoked
	old := time.Duration(0)
	if c.stretched {
		old = now.since(c.received)
	}
	c.keys = keys
	c.received = now
	c.expires = expires
	c.lifetime = time.Duration(snapshot.MaxStalenessSeconds) * time.Second
	c.silence = min(time.Duration(min(snapshot.MaxSilenceSeconds, 86400))*time.Second, maxSilence)
	c.stretched = false
	c.invalidated = false
	c.mu.Unlock()
	if old > 0 {
		c.logf("the control plane answers again: this relay lived on its old list for %s", old.Round(time.Second))
	}
	if revoked && c.onInvalidate != nil {
		c.onInvalidate()
	}
	return nil
}

// onOldList is how old the list is, or zero while it is within its ordinary life.
func (c *AdmissionCache) onOldList() time.Duration {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if !c.stretched {
		return 0
	}
	return c.now().since(c.received)
}

// refused empties the list at once: this relay is no longer one of the control plane's.
func (c *AdmissionCache) refused() {
	c.mu.Lock()
	had := !c.invalidated && !c.received.wall.IsZero()
	c.invalidated = true
	c.keys = map[[32]byte]bool{}
	c.lifetime, c.silence = 0, 0
	c.stretched = false
	had = c.standIn.homeRefused() || had
	c.mu.Unlock()
	if had && c.onInvalidate != nil {
		c.onInvalidate()
	}
}

func (c *AdmissionCache) Expire() {
	c.mu.Lock()
	now := c.now()
	held := !c.invalidated && !c.received.wall.IsZero()
	expired := held && !c.live(now)
	stretched := held && !expired && !c.stretched && !c.fresh(now)
	if stretched {
		c.stretched = true
	}
	alone := !c.live(now) && c.named(now)
	lost := expired && !(alone && c.standIn.covers(c.keys)) || c.standIn.inUse && !alone
	c.standIn.inUse = alone
	if expired {
		c.invalidated = true
		c.keys = map[[32]byte]bool{}
	}
	left := c.silence - now.since(c.received)
	c.mu.Unlock()
	if stretched {
		c.logf("the control plane is silent: the devices on the last list may go on for %s", left.Round(time.Second))
	}
	if lost && c.onInvalidate != nil {
		c.onInvalidate()
	}
}

// Run refreshes in the background and independently expires sessions while a
// refresh is blocked by an unavailable control plane.
func (c *AdmissionCache) Run(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = 15 * time.Second
	}
	go func() {
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				c.Expire()
			}
		}
	}()
	for {
		_ = c.Refresh(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}
