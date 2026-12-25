package bridge

import (
	"context"
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func tcpPair(t *testing.T) (a, b net.Conn) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if a, err = net.Dial("tcp", l.Addr().String()); err != nil {
		t.Fatal(err)
	}
	if b, err = l.Accept(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = a.Close(); _ = b.Close() })
	return a, b
}

// A request that ends by closing its half still gets its whole answer.
func TestAnswerArrivesAfterTheClientHasFinishedSending(t *testing.T) {
	browser, client := tcpPair(t)
	outbound, server := tcpPair(t)
	go pipeDevice(client, outbound)

	_, _ = io.WriteString(browser, "question")
	_ = browser.(*net.TCPConn).CloseWrite()
	if got, err := io.ReadAll(server); err != nil || string(got) != "question" {
		t.Fatalf("the server got %q, %v", got, err)
	}
	time.Sleep(50 * time.Millisecond) // the answer takes a moment
	_, _ = io.WriteString(server, "answer")
	_ = server.Close()
	_ = browser.SetReadDeadline(time.Now().Add(5 * time.Second))
	got := make([]byte, 6)
	if _, err := io.ReadFull(browser, got); err != nil || string(got) != "answer" {
		t.Fatalf("the client got %q, %v", got, err)
	}
}

// A server that never closes its half must not keep the connection of a client that has gone.
func TestAHalfClosedSilentConnectionEnds(t *testing.T) {
	browser, client := tcpPair(t)
	outbound, _ := tcpPair(t)
	done := make(chan struct{})
	none := func(int64) {}
	go func() {
		defer close(done)
		_ = copyBoth(context.Background(), client, outbound, 100*time.Millisecond, none, none)
	}()
	_ = browser.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("it stayed open")
	}
}

func TestTheNameCacheIsBounded(t *testing.T) {
	r := NewDoHResolver(nil)
	for i := range maxCachedNames + 10 {
		r.remember(fmt.Sprintf("%d.example", i), nil, time.Hour)
	}
	if n := len(r.cache); n > maxCachedNames {
		t.Fatalf("%d names kept", n)
	}
}
