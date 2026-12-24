package dataplane

import (
	"context"
	"net/netip"
	"testing"
	"time"
)

// A connection that sends while nobody reads the local stack any more holds its lock until somebody does, and closing
// the stack waits for that lock.
func TestCloseDoesNotWaitForAPacketNobodyReads(t *testing.T) {
	back, err := newNetstackBackend(Config{Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/32")}, MTU: 1280})
	if err != nil {
		t.Fatal(err)
	}
	f := newFilteredTUN(back.tunDevice(), nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dialed := make(chan struct{})
	go func() {
		defer close(dialed)
		_, _ = back.dialContext(ctx, "tcp", "100.64.0.2:80")
	}()
	time.Sleep(100 * time.Millisecond) // until its first packet waits for a reader

	closed := make(chan struct{})
	go func() {
		defer close(closed)
		_ = f.Close()
	}()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Close waits for a packet that nobody reads")
	}
	cancel()
	<-dialed
}
