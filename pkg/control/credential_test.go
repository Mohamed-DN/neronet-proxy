package control

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

// The heartbeat replaces the credential while the wait for a change sends it. Run with -race.
func TestTheCredentialIsReplacedWhileOtherCallsSendIt(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v4/control/heartbeat" {
			_ = json.NewEncoder(w).Encode(HeartbeatResponse{Acknowledged: true, NewCredential: "nnt1_new"})
			return
		}
		_ = json.NewEncoder(w).Encode(ChangesResponse{NetmapVersion: 1})
	}))
	defer s.Close()
	c := NewClient(s.URL)
	c.SetAuthToken("fleet")
	var wg sync.WaitGroup
	for _, call := range []func() error{
		func() error { _, err := c.AwaitChange(context.Background(), 0); return err },
		func() error { _, err := c.SendHeartbeat(context.Background(), "n", nil, 0, 0, 0, 0, false); return err },
	} {
		wg.Go(func() {
			for range 20 {
				if err := call(); err != nil {
					t.Error(err)
				}
			}
		})
	}
	wg.Wait()
}

// A refusal of the old credential that arrives after a new one was issued must not throw the new one away.
func TestALateRefusalKeepsTheNewerCredential(t *testing.T) {
	var c *Client
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.setCredential("nnt1_newer")
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer s.Close()
	c = NewClient(s.URL)
	c.setCredential("nnt1_old")
	if _, err := c.SendHeartbeat(context.Background(), "n", nil, 0, 0, 0, 0, false); !errors.Is(err, ErrUnauthorized) {
		t.Fatal(err)
	}
	if c.authToken != "nnt1_newer" {
		t.Fatalf("the credential is %q", c.authToken)
	}
}

func TestOnlyTheControlPlanesOwnWordExcludesANode(t *testing.T) {
	for body, want := range map[string]bool{
		`{"error":"node is quarantined","code":"node_excluded"}`: true,
		`{"error":"waiting","code":"awaiting_approval"}`:         true,
		`{"error":"forbidden"}`:                                  false,
		`<html>blocked by a firewall</html>`:                     false,
	} {
		s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(body))
		}))
		_, err := NewClient(s.URL).SendHeartbeat(context.Background(), "n", nil, 0, 0, 0, 0, false)
		s.Close()
		if err == nil || errors.Is(err, ErrExcluded) != want {
			t.Errorf("%s: %v", body, err)
		}
	}
}
