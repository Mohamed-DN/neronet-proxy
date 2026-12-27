package derpwire

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/types/key"
)

func eventually(t *testing.T, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if f() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition did not become true within five seconds")
}

func TestAuthenticatedPoolTwoHomesAndSharedSessions(t *testing.T) {
	a, b := key.NewNode(), key.NewNode()
	allowed := map[[32]byte]bool{a.Public().Raw32(): true, b.Public().Raw32(): true}
	var mu sync.RWMutex
	admit := func(k [32]byte) bool { mu.RLock(); defer mu.RUnlock(); return allowed[k] }
	var relays []Relay
	roots := x509.NewCertPool()
	var servers []*RelayServer
	for _, id := range []string{"primary", "secondary"} {
		r, err := NewRelay(key.NewNode().Raw32(), admit, Limits{}, t.Logf)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Close() })
		s := httptest.NewTLSServer(r)
		t.Cleanup(s.Close)
		roots.AddCert(s.Certificate())
		relays = append(relays, Relay{id, s.URL + "/derp"})
		servers = append(servers, r)
	}
	packets := make(chan string, 32)
	pa, err := NewPool(a.Raw32(), &tls.Config{RootCAs: roots}, nil, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pa.Close() })
	pb, err := NewPool(b.Raw32(), &tls.Config{RootCAs: roots}, func(relay string, source [32]byte, packet []byte) {
		if source != a.Public().Raw32() {
			t.Error("source identity mismatch")
		}
		packets <- relay + ":" + string(packet)
	}, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pb.Close() })
	if err := pa.Configure(relays); err != nil {
		t.Fatal(err)
	}
	if err := pb.Configure(relays); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() bool { return len(pa.Homes()) == 2 && len(pb.Homes()) == 2 })
	for _, r := range relays {
		for i := 0; i < 5; i++ {
			if err := pa.Send(r.ID, b.Public().Raw32(), []byte("opaque")); err != nil {
				t.Fatal(err)
			}
		}
	}
	for i := 0; i < 10; i++ {
		select {
		case <-packets:
		case <-time.After(time.Second):
			t.Fatal("ciphertext was not delivered")
		}
	}
	if pa.Connections() != 2 || pb.Connections() != 2 {
		t.Fatal("per-peer sends created duplicate local identity sessions")
	}
	// A lost primary must leave the already-authenticated secondary available.
	_ = servers[0].Close()
	if err := pa.Send("secondary", b.Public().Raw32(), []byte("secondary-live")); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-packets:
		if got != "secondary:secondary-live" {
			t.Fatal(got)
		}
	case <-time.After(time.Second):
		t.Fatal("secondary did not deliver")
	}
	// Revocation reaches existing sessions, not only the next registration.
	mu.Lock()
	delete(allowed, a.Public().Raw32())
	mu.Unlock()
	servers[1].Invalidate()
	eventually(t, func() bool { return len(pa.Homes()) == 0 })
	// The unrevoked receiver authenticates again after the server rotation.
	eventually(t, func() bool { return len(pb.Homes()) == 1 })
}

func TestUntrustedCAAndUnadmittedPrivateIdentityNeverBecomeHomes(t *testing.T) {
	good := key.NewNode()
	var admitted atomic.Uint32
	r, err := NewRelay(key.NewNode().Raw32(), func(k [32]byte) bool { admitted.Add(1); return k == good.Public().Raw32() }, Limits{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s := httptest.NewTLSServer(r)
	t.Cleanup(s.Close)
	trusted := x509.NewCertPool()
	trusted.AddCert(s.Certificate())
	for _, tc := range []struct {
		name    string
		private [32]byte
		roots   *x509.CertPool
	}{
		{"wrong-ca", good.Raw32(), x509.NewCertPool()},
		{"wrong-private-identity", key.NewNode().Raw32(), trusted},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, err := NewPool(tc.private, &tls.Config{RootCAs: tc.roots}, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer p.Close()
			if err := p.Configure([]Relay{{"relay", s.URL + "/derp"}}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(800 * time.Millisecond)
			if len(p.Homes()) != 0 {
				t.Fatal("untrusted or unadmitted identity advertised a receiver home")
			}
			if err := p.Send("relay", good.Public().Raw32(), []byte("no")); err == nil {
				t.Fatal("send accepted before authenticated admission")
			}
		})
	}
	if admitted.Load() == 0 {
		t.Fatal("test never reached the real admission callback")
	}
}

func TestReplacementConnectionSurvivesOldClientClose(t *testing.T) {
	a, b := key.NewNode(), key.NewNode()
	r, err := NewRelay(key.NewNode().Raw32(), func(k [32]byte) bool { return k == a.Public().Raw32() || k == b.Public().Raw32() }, Limits{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s := httptest.NewTLSServer(r)
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	newPool := func(private [32]byte, handler Handler) *Pool {
		p, err := NewPool(private, &tls.Config{RootCAs: roots}, handler, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = p.Close() })
		if err := p.Configure([]Relay{{"relay", s.URL + "/derp"}}); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() bool { return len(p.Homes()) == 1 })
		return p
	}
	pa := newPool(a.Raw32(), nil)
	old := newPool(b.Raw32(), nil)
	received := make(chan string, 1)
	_ = newPool(b.Raw32(), func(_ string, _ [32]byte, b []byte) { received <- string(b) })
	_ = old.Close()
	if err := pa.Send("relay", b.Public().Raw32(), []byte("replacement")); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-received:
		if got != "replacement" {
			t.Fatal(got)
		}
	case <-time.After(time.Second):
		t.Fatal("closing old connection removed replacement identity")
	}
}

// A relay that is down is not asked twice a second for as long as it stays down, and comes back into use by itself.
func TestARelayThatIsDownIsTriedLessAndLessOften(t *testing.T) {
	self := key.NewNode()
	r, err := NewRelay(key.NewNode().Raw32(), func([32]byte) bool { return true }, Limits{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	var tries atomic.Int32
	var up atomic.Bool
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tries.Add(1)
		if !up.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		r.ServeHTTP(w, req)
	}))
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	p, err := NewPool(self.Raw32(), &tls.Config{RootCAs: roots}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if err := p.Configure([]Relay{{"relay", s.URL + "/derp"}}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Second)
	if n := tries.Load(); n < 2 || n > 6 {
		t.Errorf("%d tries in 5 s", n)
	}
	up.Store(true)
	eventually(t, func() bool { return len(p.Homes()) == 1 })
}

// line stands between a pool and a relay. While it is dead it takes what is written and passes nothing on, as a router
// that lost its own line: neither side is told.
type line struct {
	dead  atomic.Bool
	conns atomic.Int32
}

func (l *line) to(t *testing.T, target string) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			l.conns.Add(1)
			far, err := net.Dial("tcp", target)
			if err != nil {
				_ = c.Close()
				continue
			}
			// A connection that was cut stays cut, as after minutes without a line.
			var cut atomic.Bool
			pass := func(to, from net.Conn) {
				defer to.Close()
				buffer := make([]byte, 32<<10)
				for {
					n, err := from.Read(buffer)
					if l.dead.Load() {
						cut.Store(true)
					}
					if err != nil {
						return
					}
					if !cut.Load() {
						_, _ = to.Write(buffer[:n])
					}
				}
			}
			go pass(far, c)
			go pass(c, far)
		}
	}()
	return "https://" + ln.Addr().String() + "/derp"
}

func poolOver(t *testing.T, l *line) *Pool {
	t.Helper()
	r, err := NewRelay(key.NewNode().Raw32(), func([32]byte) bool { return true }, Limits{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	s := httptest.NewTLSServer(r)
	t.Cleanup(s.Close)
	roots := x509.NewCertPool()
	roots.AddCert(s.Certificate())
	p, err := NewPool(key.NewNode().Raw32(), &tls.Config{RootCAs: roots}, nil, t.Logf)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Close() })
	if err := p.Configure([]Relay{{"relay", l.to(t, s.Listener.Addr().String())}}); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() bool { return len(p.Homes()) == 1 })
	return p
}

// talk writes to a peer ten times a second for d. The relay does not know the peer and has nothing to say to that.
func talk(p *Pool, d time.Duration) {
	peer := key.NewNode().Public().Raw32()
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		_ = p.Send("relay", peer, []byte{wireGuardData})
	}
}

func TestAConnectionThatDiedWithoutAWordIsReplaced(t *testing.T) {
	t.Parallel()
	l := &line{}
	p := poolOver(t, l)
	l.dead.Store(true)
	talk(p, time.Second)
	l.dead.Store(false)
	talk(p, quietAfter+answerIn+2*time.Second)
	if n := l.conns.Load(); n != 2 || len(p.Homes()) != 1 {
		t.Fatalf("%d connections, homes %v", n, p.Homes())
	}
}

func TestAQuietRelayThatAnswersKeepsItsConnection(t *testing.T) {
	t.Parallel()
	l := &line{}
	p := poolOver(t, l)
	talk(p, 2*(quietAfter+answerIn))
	if n := l.conns.Load(); n != 1 {
		t.Fatalf("%d connections to a relay that answers", n)
	}
}

func TestNothingIsAskedOfAConnectionThatCarriesNothing(t *testing.T) {
	t.Parallel()
	l := &line{}
	p := poolOver(t, l)
	l.dead.Store(true)
	time.Sleep(quietAfter + answerIn + 2*time.Second)
	if n := l.conns.Load(); n != 1 {
		t.Fatalf("%d connections without a packet to send", n)
	}
	_ = p
}

func TestARelayIsTriedSoonerWhileThereIsSomethingToSend(t *testing.T) {
	t.Parallel()
	tries := func(send bool) int32 {
		var n atomic.Int32
		s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			n.Add(1)
			http.Error(w, "down", http.StatusServiceUnavailable)
		}))
		defer s.Close()
		roots := x509.NewCertPool()
		roots.AddCert(s.Certificate())
		p, err := NewPool(key.NewNode().Raw32(), &tls.Config{RootCAs: roots}, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		if err := p.Configure([]Relay{{"relay", s.URL + "/derp"}}); err != nil {
			t.Fatal(err)
		}
		if send {
			talk(p, 14*time.Second)
		} else {
			time.Sleep(14 * time.Second)
		}
		return n.Load()
	}
	var quiet, busy int32
	var wg sync.WaitGroup
	wg.Go(func() { quiet = tries(false) })
	wg.Go(func() { busy = tries(true) })
	wg.Wait()
	// At 0, 0.5, 1.5, 3.5, 7.5 and 12.5 s, up to a quarter earlier; and every 1.5 to 2 s from the third on.
	if quiet > 7 || busy < 8 || busy > 13 {
		t.Fatalf("%d tries with nothing to send, %d with something", quiet, busy)
	}
}

// The time for one address does not count what it took to find the addresses, and one that is silent, or refuses, leaves the
// next one its turn.
func TestARelayIsReachedByASlowNameAndPastADeadAddress(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	real := lookupHost
	defer func() { lookupHost = real }()
	for name, tc := range map[string]struct {
		takes     time.Duration
		addresses []string
		within    time.Duration
	}{
		"name server that is off": {dialFor + 500*time.Millisecond, []string{"127.0.0.1"}, dialFor + 2*time.Second},
		"address that refuses":    {0, []string{"127.0.0.9", "127.0.0.1"}, addressGap},
		"address that is silent":  {0, []string{"192.0.2.1", "127.0.0.1"}, 2 * time.Second},
	} {
		t.Run(name, func(t *testing.T) {
			lookupHost = func(ctx context.Context, _ string) ([]string, error) {
				select {
				case <-time.After(tc.takes):
					return tc.addresses, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			begun := time.Now()
			c, err := dialRelay(ctx, "tcp", "relay.test:"+port)
			if err != nil {
				t.Fatal(err)
			}
			_ = c.Close()
			if took := time.Since(begun); took > tc.within {
				t.Fatalf("took %s", took)
			}
		})
	}
	t.Run("only addresses that refuse", func(t *testing.T) {
		lookupHost = func(context.Context, string) ([]string, error) { return []string{"127.0.0.8", "127.0.0.9"}, nil }
		if c, err := dialRelay(t.Context(), "tcp", "relay.test:"+port); err == nil {
			_ = c.Close()
			t.Fatal("connected to an address where nobody listens")
		}
	})
}

// The app gives the program another resolver after the start (pkg/clientcore, pkg/mobile). The name of a relay is asked there.
func TestTheNameOfARelayIsAskedOfTheResolverInUse(t *testing.T) {
	before := net.DefaultResolver
	defer func() { net.DefaultResolver = before }()
	var asked atomic.Int32
	net.DefaultResolver = &net.Resolver{PreferGo: true, Dial: func(context.Context, string, string) (net.Conn, error) {
		asked.Add(1)
		return nil, errors.New("no name server in this test")
	}}
	if c, err := dialRelay(t.Context(), "tcp", "relay.test:443"); err == nil {
		_ = c.Close()
		t.Fatal("connected to a name that does not exist")
	}
	if asked.Load() == 0 {
		t.Fatal("the resolver in use was not asked")
	}
}
