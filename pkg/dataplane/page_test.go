package dataplane

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
)

// A phone reaches a page through its gateway. The door is told who comes for what, and every connection ends when the
// access does.
func TestAPageIsOpenedByTheDoorForWhoMay(t *testing.T) {
	tr := newTriangle(t, devicePolicy(deviceAddr, []acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolTCP, 2342, acl.ActionAccept)}, nil), true)
	at := netip.MustParseAddrPort(serviceAt + ":443")
	table := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "photos"})
	there := tr.n.peerEntry()
	there.AllowedIPs = append(there.AllowedIPs, prefix32(serviceAt))
	phone := tr.d.peerEntry()
	phone.PresharedKey, phone.Endpoint = testPSK, ""
	if err := tr.g.dev.SetPeers([]Peer{there, phone}); err != nil {
		t.Fatal(err)
	}
	tr.g.dev.SetServices(table(gwAddr))

	var may atomic.Bool
	may.Store(true)
	var mu sync.Mutex
	doors := 0
	if err := tr.n.dev.SetDoorway(&Doorway{
		May: func(from netip.Addr, s ServiceAddress) bool {
			return may.Load() && from == netip.MustParseAddr(deviceAddr) && s.Node.Port() == 2342
		},
		Bring: func(_ context.Context, from netip.Addr, page string, plain bool) (net.Conn, error) {
			ours, theirs := net.Pipe()
			mu.Lock()
			doors++
			mu.Unlock()
			if plain {
				page += " without https"
			}
			go func() {
				defer func() { _ = theirs.Close() }()
				in := bufio.NewReader(theirs)
				for {
					line, err := in.ReadString('\n')
					if err != nil {
						return
					}
					_, _ = fmt.Fprintf(theirs, "%s for %s: %s", from, page, line)
				}
			}()
			return ours, nil
		},
	}); err != nil {
		t.Fatal(err)
	}
	tr.n.dev.SetServices(table(meshAddr))

	open := func(total time.Duration) (net.Conn, *bufio.Reader, error) {
		err := errors.New("not tried")
		for end := time.Now().Add(total); time.Now().Before(end); {
			ctx, stop := context.WithTimeout(context.Background(), 2*time.Second)
			var c net.Conn
			c, err = tr.d.dev.DialContext(ctx, "tcp", at.String())
			stop()
			if err == nil {
				return c, bufio.NewReader(c), nil
			}
		}
		return nil, nil, err
	}
	ask := func(c net.Conn, r *bufio.Reader) (string, error) {
		_ = c.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := io.WriteString(c, "hello\n"); err != nil {
			return "", err
		}
		return r.ReadString('\n')
	}
	c, r, err := open(12 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if got, err := ask(c, r); got != deviceAddr+" for photos: hello\n" {
		t.Fatalf("%q, %v", got, err)
	}
	if got, err := said(tr.d.dev, serviceAt+":2342", 2*time.Second); err == nil {
		t.Errorf("another port of the page answers %q", got)
	}

	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	plain, err := tr.d.dev.DialContext(ctx, "tcp", serviceAt+":80")
	stop()
	if err != nil {
		t.Fatal(err)
	}
	if got, err := ask(plain, bufio.NewReader(plain)); got != deviceAddr+" for photos without https: hello\n" {
		t.Errorf("at the port of http: %q, %v", got, err)
	}
	_ = plain.Close()

	// Asked again with nothing changed, it stays.
	tr.n.dev.JudgePages()
	if got, err := ask(c, r); got == "" {
		t.Fatalf("a connection that may stay was closed: %v", err)
	}
	// The address goes to another page that the phone may open too: what is open was for the first one.
	other := services(t, ServiceAddress{Proto: ProtoTCP, At: at, Node: netip.MustParseAddrPort(meshAddr + ":2342"), Page: "notes"})
	tr.n.dev.SetServices(other(meshAddr))
	var late net.Error
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := r.ReadByte(); err == nil || errors.As(err, &late) && late.Timeout() {
		t.Errorf("a connection to one page went on at the address of another: %v", err)
	}
	if c, r, err = open(3 * time.Second); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = c.Close() }()
	if got, err := ask(c, r); got != deviceAddr+" for notes: hello\n" {
		t.Fatalf("%q, %v", got, err)
	}
	may.Store(false)
	tr.n.dev.JudgePages()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	if _, err := r.ReadByte(); err == nil || errors.As(err, &late) && late.Timeout() {
		t.Errorf("the connection outlived the access: %v", err)
	}
	mu.Lock()
	before := doors
	mu.Unlock()
	if c, _, err := open(time.Second); err == nil {
		_ = c.Close()
		t.Error("a new connection came in without access")
	}
	mu.Lock()
	defer mu.Unlock()
	if doors != before {
		t.Error("the door was asked for somebody who may not come in")
	}
}
