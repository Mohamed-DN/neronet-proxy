package control

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// A request on a connection of the network the node has left gets no answer and no error: it must end when the change is
// known, not at its timeout, and the next one must use a new connection.
func TestAChangeOfNetworkEndsTheRequestsInFlight(t *testing.T) {
	arrived, release := make(chan struct{}, 2), make(chan struct{})
	answer := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if answer {
			_, _ = w.Write([]byte(`{"netmap_version":7}`))
			return
		}
		arrived <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(release)
	c := NewClient(srv.URL)
	failed := make(chan error, 1)
	go func() {
		_, err := c.AwaitChange(context.Background(), 1)
		failed <- err
	}()
	<-arrived
	answer = true
	c.NetworkChanged()
	select {
	case err := <-failed:
		if err == nil {
			t.Fatal("the request on the lost connection succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the request is still waiting for the old network")
	}
	if v, err := c.AwaitChange(context.Background(), 1); err != nil || v != 7 {
		t.Fatalf("after the change: %d, %v", v, err)
	}
	c.conns.mu.Lock()
	defer c.conns.mu.Unlock()
	if len(c.conns.live) != 1 {
		t.Fatalf("%d connections kept", len(c.conns.live))
	}
}
