package dataplane

import (
	"context"
	"net/netip"
	"sync"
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

// Connections that still send while the stack closes: the program must neither stop nor crash.
func TestCloseUnderTraffic(t *testing.T) {
	for range 50 {
		back, err := newNetstackBackend(Config{Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.1/32")}, MTU: 1280})
		if err != nil {
			t.Fatal(err)
		}
		dev := back.tunDevice()
		var busy sync.WaitGroup
		busy.Go(func() {
			buf := [][]byte{make([]byte, 2048)}
			for {
				if _, err := dev.Read(buf, []int{0}, 0); err != nil {
					return
				}
			}
		})
		started := make(chan struct{}, 8)
		for range 8 {
			busy.Go(func() {
				c, err := back.dialContext(context.Background(), "udp", "100.64.0.2:9")
				started <- struct{}{}
				if err != nil {
					return
				}
				defer c.Close()
				for {
					if _, err := c.Write([]byte("x")); err != nil {
						return
					}
				}
			})
		}
		for range 8 {
			<-started
		}
		done := make(chan struct{})
		go func() { defer close(done); _ = dev.Close(); _ = dev.Close(); busy.Wait() }()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("closing under traffic did not end")
		}
	}
}
