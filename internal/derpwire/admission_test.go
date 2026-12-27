package derpwire

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestAdmissionServiceCredentialRevocationAndAbsoluteExpiry(t *testing.T) {
	identity := [32]byte{1}
	var deny, revoked atomic.Bool
	var invalidations atomic.Uint32
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer distinct-service-credential" || deny.Load() {
			w.WriteHeader(401)
			return
		}
		keys := []string{hex.EncodeToString(identity[:])}
		if revoked.Load() {
			keys = nil
		}
		_ = json.NewEncoder(w).Encode(AdmissionSnapshot{Keys: keys, GeneratedAtUnix: time.Now().Unix(), MaxStalenessSeconds: 2})
	}))
	defer s.Close()
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	c, err := NewAdmissionCache(s.URL, "distinct-service-credential", &tls.Config{RootCAs: roots}, func() { invalidations.Add(1) })
	if err != nil {
		t.Fatal(err)
	}
	if c.Allows(identity) {
		t.Fatal("uninitialised cache allowed identity")
	}
	if err := c.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !c.Allows(identity) {
		t.Fatal("authenticated snapshot was not applied")
	}
	revoked.Store(true)
	if err := c.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if c.Allows(identity) || invalidations.Load() != 1 {
		t.Fatal("revocation did not invalidate existing sessions")
	}
	revoked.Store(false)
	if err := c.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	deny.Store(true)
	if err := c.Refresh(context.Background()); err == nil {
		t.Fatal("wrong service authority was accepted")
	}
	eventually(t, func() bool { c.Expire(); return !c.Allows(identity) })
	if invalidations.Load() != 2 {
		t.Fatal("expiry failed to close sessions")
	}
	c.Expire()
	if invalidations.Load() != 2 {
		t.Fatal("expired cache repeatedly invalidated sessions")
	}
}

// server answers the relay as the test says and counts what it was told about a silence.
type admissionServer struct {
	status   atomic.Int32
	silence  atomic.Int64
	keys     atomic.Pointer[[]string]
	reported atomic.Pointer[string]
	*httptest.Server
}

// silentCache is a cache with one device on its list, an ordinary life of a minute and a clock that the test moves.
func silentCache(t *testing.T, silence int64) (*AdmissionCache, *admissionServer, func(time.Duration), *atomic.Uint32, [32]byte) {
	t.Helper()
	identity := [32]byte{1}
	s := &admissionServer{}
	s.status.Store(http.StatusOK)
	s.silence.Store(silence)
	s.keys.Store(&[]string{hex.EncodeToString(identity[:])})
	var moved atomic.Int64
	clock := func() time.Time { return time.Now().Add(time.Duration(moved.Load())) }
	s.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		told := r.Header.Get(SilenceHeader)
		s.reported.Store(&told)
		if code := int(s.status.Load()); code != http.StatusOK {
			w.WriteHeader(code)
			return
		}
		_ = json.NewEncoder(w).Encode(AdmissionSnapshot{Keys: *s.keys.Load(), GeneratedAtUnix: clock().Unix(), MaxStalenessSeconds: 60, MaxSilenceSeconds: s.silence.Load()})
	}))
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	var closed atomic.Uint32
	c, err := NewAdmissionCache(s.URL, "credential", &tls.Config{RootCAs: roots}, func() { closed.Add(1) })
	if err != nil {
		t.Fatal(err)
	}
	c.now = func() moment { now := clock(); return moment{steady: now, wall: now.Round(0)} }
	if err := c.Refresh(context.Background()); err != nil || !c.Allows(identity) {
		t.Fatalf("the first list was not taken: %v", err)
	}
	return c, s, func(d time.Duration) { moved.Add(int64(d)) }, &closed, identity
}

func TestTheListLivesLongerOnlyInSilence(t *testing.T) {
	for name, tc := range map[string]struct {
		status  int
		silence int64
		lives   time.Duration
	}{
		"a gateway without its server":      {502, 3600, time.Hour},
		"a server that starts":              {503, 3600, time.Hour},
		"a gateway that waits":              {504, 3600, time.Hour},
		"a list that asks for more":         {503, 86400, time.Hour},
		"a list that asks for less":         {503, 300, 5 * time.Minute},
		"a server from before":              {503, 0, time.Minute},
		"a server that fails":               {500, 3600, time.Minute},
		"a server that is asked too often":  {429, 3600, time.Minute},
		"an answer that sends it elsewhere": {302, 3600, time.Minute},
		"refused, the credential is gone":   {401, 3600, 0},
		"refused, not allowed":              {403, 3600, 0},
		"refused, no such place":            {404, 3600, 0},
	} {
		t.Run(name, func(t *testing.T) {
			c, s, wait, closed, device := silentCache(t, tc.silence)
			s.status.Store(int32(tc.status))
			if c.Refresh(context.Background()) == nil {
				t.Fatal("no error")
			}
			if tc.lives == 0 {
				if c.Allows(device) || c.Valid() || closed.Load() != 1 {
					t.Fatal("a refused relay went on with its list")
				}
				return
			}
			wait(tc.lives - 5*time.Second)
			if c.Expire(); !c.Allows(device) || !c.Valid() || closed.Load() != 0 {
				t.Fatalf("closed before %s", tc.lives)
			}
			wait(6 * time.Second)
			if c.Expire(); c.Allows(device) || c.Valid() || closed.Load() != 1 {
				t.Fatalf("still open after %s", tc.lives)
			}
		})
	}
}

func TestSilenceIsNobodyAtAll(t *testing.T) {
	c, s, wait, _, device := silentCache(t, 3600)
	s.Close()
	if c.Refresh(context.Background()) == nil {
		t.Fatal("no error")
	}
	wait(59 * time.Minute)
	if c.Expire(); !c.Allows(device) {
		t.Fatal("nobody answers, and the list ended early")
	}

	// Somebody else in its place is no silence.
	c, _, wait, _, device = silentCache(t, 3600)
	c.client.Transport.(*http.Transport).CloseIdleConnections()
	c.client.Transport.(*http.Transport).TLSClientConfig.RootCAs = x509.NewCertPool()
	if c.Refresh(context.Background()) == nil {
		t.Fatal("an unknown certificate was taken")
	}
	wait(61 * time.Second)
	if c.Expire(); c.Allows(device) {
		t.Fatal("a stranger in the place of the server kept the list alive")
	}
}

func TestAfterTheSilence(t *testing.T) {
	c, s, wait, closed, device := silentCache(t, 3600)
	s.status.Store(503)
	_ = c.Refresh(context.Background())
	wait(20 * time.Minute)
	c.Expire()
	_ = c.Refresh(context.Background())
	if told := *s.reported.Load(); told < "1199" || told > "1205" || len(told) != 4 {
		t.Fatalf("the silence it told is %q seconds", told)
	}

	// The answer after it is an ordinary one: a failure that is no silence ends the old list.
	s.status.Store(500)
	_ = c.Refresh(context.Background())
	if c.Expire(); c.Allows(device) || closed.Load() != 1 {
		t.Fatal("a server that answers badly kept the old list alive")
	}

	// A shorter list replaces the longer one, and nothing more is told.
	s.status.Store(200)
	if err := c.Refresh(context.Background()); err != nil || !c.Allows(device) {
		t.Fatalf("not open again: %v", err)
	}
	s.keys.Store(&[]string{})
	if err := c.Refresh(context.Background()); err != nil || c.Allows(device) || closed.Load() != 2 {
		t.Fatal("a device that was blocked meanwhile is still let in")
	}
	if told := *s.reported.Load(); told != "" {
		t.Fatalf("it tells a silence that is over: %q", told)
	}
}

func TestTheLongerOfTwoClocksCounts(t *testing.T) {
	for name, move := range map[string]moment{
		"the clock on the wall is turned back": {steady: time.Now().Add(6 * time.Minute), wall: time.Now().Add(-time.Hour)},
		"the machine slept":                    {steady: time.Now(), wall: time.Now().Add(6 * time.Minute)},
	} {
		c, s, _, _, device := silentCache(t, 300)
		s.status.Store(503)
		_ = c.Refresh(context.Background())
		if !c.Allows(device) {
			t.Fatal("closed at once")
		}
		c.now = func() moment { return move }
		if c.Expire(); c.Allows(device) {
			t.Fatalf("%s: the list lived longer than its five minutes", name)
		}
	}
}
