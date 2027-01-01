package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/internal/derpwire"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

func jsonOf(v any) ([]byte, error) { return json.Marshal(v) }

func relayFrom(b *bench, from string) *relayKeys {
	b.Helper()
	r := httptest.NewRequest("GET", "/v1/relay-keys", nil)
	r.RemoteAddr = from
	w := httptest.NewRecorder()
	b.relayHandler().ServeHTTP(w, r)
	if w.Code != 200 {
		if w.Body.Len() != 0 {
			b.Fatalf("the relay hears %q", w.Body)
		}
		return nil
	}
	var out relayKeys
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		b.Fatal(err)
	}
	return &out
}

func TestTheRelayHearsWhoMayUseIt(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindPeople)
	if relayFrom(b, "192.0.2.1:5") != nil {
		t.Fatal("another computer reads the keys")
	}
	if w := b.send("GET", "/v1/relay-keys", nil, nil); w.Code != 404 {
		t.Fatalf("the public address answers %d", w.Code)
	}
	if got := b.relay(); len(got.Keys) != 4 || len(got.Closed) != 0 || got.NotAfter > b.clock().unix()+3600 || got.NotAfter < b.clock().unix()+3500 {
		t.Fatalf("%+v", got)
	}
	w := b.browser()
	w.signIn(code(1))
	w.block("person", "bruno")
	got := b.relay()
	if slices.Contains(got.Keys, nodeKey(2)) || len(got.Keys) != 3 || !slices.Equal(got.Closed, []string{nodeKey(2)}) {
		t.Fatalf("%+v", got)
	}
	// The relay reads the same fields.
	raw := must(json.Marshal(got))
	var there derpwire.StandInKeys
	if err := json.Unmarshal(raw, &there); err != nil || string(must(json.Marshal(there))) != string(raw) {
		t.Fatalf("%s became %+v", raw, there)
	}
	b.wait(time.Hour)
	if b.relay() != nil {
		t.Fatal("keys after the grant")
	}
}

func TestLimitsForTheDevices(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	count := func(times int, f func() int) (refused int) {
		for range times {
			if f() == http.StatusTooManyRequests {
				refused++
			}
		}
		return refused
	}
	if got := count(8, func() int { s, _, _ := b.beat(0); return s }); got != 2 {
		t.Fatalf("a device that asks 8 times at once is refused %d times", got)
	}
	if s, _, _ := b.beat(1); s != 200 {
		t.Fatal("the other one pays for it")
	}
	if got := count(150, func() int { return b.beatRaw(2, nodeCred(0)).Code }); got < 40 || got > 60 {
		t.Fatalf("150 wrong credentials, %d refused", got)
	}
	b.wait(10 * time.Minute)
	if s, _, _ := b.beat(2); s != 200 {
		t.Fatal("closed for ever")
	}
	if got := count(400, func() int { return b.send("GET", "/", nil, nil).Code }); got < 50 {
		t.Fatalf("400 requests, %d refused", got)
	}
}

func TestLargeAndUnendingBodies(t *testing.T) {
	b := newBench(t)
	b.put(1, nil)
	b.give(5, standin.KindNetwork)
	big := make([]byte, smallBody+1)
	for i := range big {
		big[i] = ' '
	}
	if w := b.send("POST", "/v1/beat", big, http.Header{"Authorization": {"Bearer " + nodeCred(0)}}); w.Code != 400 {
		t.Errorf("beat: %d", w.Code)
	}
	if w := b.send("POST", "/v1/list", big, nil); w.Code != 400 {
		t.Errorf("list: %d", w.Code)
	}
	r := httptest.NewRequest("PUT", "/v1/box", nil)
	for _, length := range []int64{-1, 0, largestBox + 1} {
		r.ContentLength = length
		w := httptest.NewRecorder()
		if b.handler.ServeHTTP(w, r); w.Code != 413 {
			t.Errorf("a box of %d bytes: %d", length, w.Code)
		}
	}
	// All places taken.
	for range cap(b.api.small) {
		b.api.small <- struct{}{}
	}
	if got := b.put(2, nil); got != 503 {
		t.Errorf("no place: %d", got)
	}
}
