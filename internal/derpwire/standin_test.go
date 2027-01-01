package derpwire

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type standInServer struct {
	status atomic.Int32
	answer atomic.Pointer[StandInKeys]
	asked  atomic.Int32
	*httptest.Server
}

func hexOf(keys ...[32]byte) []string {
	out := []string{}
	for _, k := range keys {
		out = append(out, hex.EncodeToString(k[:]))
	}
	return out
}

// withStandIn is silentCache with a stand-in that names the same device for an hour.
func withStandIn(t *testing.T, silence int64) (*AdmissionCache, *admissionServer, *standInServer, func(time.Duration), *atomic.Uint32, [32]byte) {
	t.Helper()
	c, home, wait, closed, device := silentCache(t, silence)
	s := &standInServer{}
	s.status.Store(200)
	s.answer.Store(&StandInKeys{Keys: hexOf(device), NotAfter: c.now().wall.Add(time.Hour).Unix()})
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.asked.Add(1)
		if code := int(s.status.Load()); code != 200 {
			w.WriteHeader(code)
			return
		}
		_ = json.NewEncoder(w).Encode(s.answer.Load())
	}))
	t.Cleanup(s.Close)
	if err := c.UseStandIn(s.URL + "/v1/relay-keys"); err != nil {
		t.Fatal(err)
	}
	return c, home, s, wait, closed, device
}

func ask(c *AdmissionCache) { _ = c.Refresh(context.Background()); c.Expire() }

func TestTheStandInIsOnThisComputer(t *testing.T) {
	c, _, _, _, _ := silentCache(t, 0)
	for _, u := range []string{"https://127.0.0.1/x", "http://192.0.2.1/x", "http://localhost/x", "http://0.0.0.0/x", "http://a@127.0.0.1/x", ""} {
		if c.UseStandIn(u) == nil {
			t.Errorf("%q was taken", u)
		}
	}
	for _, u := range []string{"http://127.0.0.1:9/x", "http://[::1]:9/x"} {
		if err := c.UseStandIn(u); err != nil {
			t.Errorf("%q: %v", u, err)
		}
	}
}

func TestTheStandInCountsOnlyInSilence(t *testing.T) {
	c, home, s, wait, closed, device := withStandIn(t, 60)
	ask(c)
	if s.asked.Load() != 0 {
		t.Fatal("asked while home answers")
	}
	home.status.Store(503)
	ask(c)
	wait(61 * time.Second)
	ask(c)
	if !c.Allows(device) || !c.Valid() || closed.Load() != 0 {
		t.Fatalf("the stand-in did not carry on: allowed %v, valid %v, closed %d", c.Allows(device), c.Valid(), closed.Load())
	}
	// Home answers, but badly: that is no silence.
	home.status.Store(500)
	ask(c)
	if c.Allows(device) || c.Valid() || closed.Load() != 1 {
		t.Fatal("the stand-in counts although home is there")
	}
	home.status.Store(200)
	ask(c)
	if !c.Allows(device) {
		t.Fatal("home does not count again")
	}
}

func TestHomeRefusesAndTheStandInOpensNothing(t *testing.T) {
	for _, code := range []int32{401, 403, 404} {
		c, home, _, wait, closed, device := withStandIn(t, 60)
		home.status.Store(503)
		wait(61 * time.Second)
		ask(c)
		if !c.Allows(device) {
			t.Fatal("the stand-in did not carry on")
		}
		before := closed.Load()
		home.status.Store(code)
		if _ = c.Refresh(context.Background()); c.Allows(device) || c.Valid() || closed.Load() != before+1 {
			t.Fatalf("%d did not close at once", code)
		}
		home.status.Store(503)
		if ask(c); c.Allows(device) || c.Valid() {
			t.Fatalf("silence after a %d opened the relay again", code)
		}
		home.status.Store(200)
		if ask(c); !c.Allows(device) {
			t.Fatal("home cannot open it again")
		}
	}
}

func TestTheStandInNeverOutlivesItsGrant(t *testing.T) {
	c, home, s, wait, closed, device := withStandIn(t, 60)
	home.status.Store(503)
	wait(2 * time.Minute)
	s.answer.Store(&StandInKeys{Keys: hexOf(device), NotAfter: c.now().wall.Add(30 * time.Second).Unix()})
	if ask(c); !c.Allows(device) {
		t.Fatal("not open")
	}
	before := closed.Load()
	wait(31 * time.Second)
	if c.Expire(); c.Allows(device) || c.Valid() || closed.Load() != before+1 {
		t.Fatal("open after the grant")
	}
	// One that promises more than a grant can last is not believed.
	s.answer.Store(&StandInKeys{Keys: hexOf(device), NotAfter: c.now().wall.Add(2 * time.Hour).Unix()})
	if ask(c); c.Allows(device) {
		t.Fatal("a grant of two hours was taken")
	}
}

func TestTheStandInStops(t *testing.T) {
	c, home, s, wait, closed, device := withStandIn(t, 60)
	home.status.Store(503)
	wait(2 * time.Minute)
	ask(c)
	before := closed.Load()
	s.status.Store(503)
	if ask(c); c.Allows(device) || closed.Load() != before+1 {
		t.Fatal("open although the stand-in has stopped")
	}
	// One that is gone is waited for, a minute.
	s.status.Store(200)
	if ask(c); !c.Allows(device) {
		t.Fatal("not open again")
	}
	s.Close()
	wait(50 * time.Second)
	if ask(c); !c.Allows(device) {
		t.Fatal("closed at once")
	}
	wait(11 * time.Second)
	if ask(c); c.Allows(device) {
		t.Fatal("open for ever on the last word")
	}
}

func TestTheStandInOnlyTakesAwayFromHomesLast(t *testing.T) {
	c, home, s, wait, closed, device := withStandIn(t, 3600)
	other, stranger := [32]byte{2}, [32]byte{3}
	both := hexOf(device, other)
	home.keys.Store(&both)
	ask(c)
	home.status.Store(503)
	end := c.now().wall.Add(time.Hour).Unix()

	// While home's own list lives, what the stand-in closed is out and who is missing in an old copy stays.
	s.answer.Store(&StandInKeys{Keys: hexOf(stranger), Closed: hexOf(device), NotAfter: end})
	ask(c)
	if c.Allows(device) || !c.Allows(other) || c.Allows(stranger) || closed.Load() != 1 {
		t.Fatal("wrong list while home's lives")
	}
	if ask(c); closed.Load() != 1 {
		t.Fatal("the same block closed everybody twice")
	}
	// The block stays when the stand-in has stopped.
	s.status.Store(503)
	if ask(c); c.Allows(device) {
		t.Fatal("the end of the grant lifted a block")
	}
	// After the life of home's list only what both name.
	s.status.Store(200)
	wait(59 * time.Minute)
	s.answer.Store(&StandInKeys{Keys: hexOf(device, other, stranger), NotAfter: c.now().wall.Add(30 * time.Minute).Unix()})
	ask(c)
	wait(2 * time.Minute)
	ask(c)
	if c.Allows(device) || !c.Allows(other) || c.Allows(stranger) {
		t.Fatal("wrong list after home's")
	}
	// Home is back and decides alone, also about the block.
	home.status.Store(200)
	if ask(c); !c.Allows(device) || !c.Allows(other) || c.Allows(stranger) {
		t.Fatal("home does not decide alone")
	}
}

func TestARelayThatStartsInTheDark(t *testing.T) {
	_, home, s, _, _, device := withStandIn(t, 3600)
	home.status.Store(503)
	c, err := NewAdmissionCache(home.URL, "credential", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	c.client = home.Client()
	if err := c.UseStandIn(s.URL); err != nil {
		t.Fatal(err)
	}
	s.status.Store(503)
	if ask(c); c.Allows(device) || c.Valid() {
		t.Fatal("open with no list and no grant")
	}
	s.status.Store(200)
	if ask(c); !c.Allows(device) || !c.Valid() || c.Allows([32]byte{}) {
		t.Fatal("the stand-in's list was not taken")
	}
	for _, bad := range []*StandInKeys{{Keys: []string{"zz"}, NotAfter: time.Now().Add(time.Minute).Unix()}, {Keys: hexOf(device)}} {
		s.answer.Store(bad)
		if ask(c); c.Allows(device) {
			t.Fatalf("%v was taken", bad)
		}
	}
}

func TestTheStandInUsesNoProxy(t *testing.T) {
	c, _, _, _, _, _ := withStandIn(t, 0)
	if c.standIn.client.Transport.(*http.Transport).Proxy != nil || !strings.HasPrefix(c.standIn.endpoint, "http://127.") {
		t.Fatal("the question could leave this computer")
	}
}
