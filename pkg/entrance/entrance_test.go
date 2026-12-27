package entrance

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"
)

const photos = "photos.home.example.org"

// hello is what Go's own client sends first.
func hello(t testing.TB, name string) []byte {
	t.Helper()
	ours, theirs := net.Pipe()
	defer func() { _ = theirs.Close() }()
	go func() {
		c := tls.Client(ours, &tls.Config{ServerName: name, InsecureSkipVerify: name == ""}) //nolint:gosec // nothing is said to anybody
		_ = c.Handshake()
		_ = ours.Close()
	}()
	head := make([]byte, 5)
	if _, err := io.ReadFull(theirs, head); err != nil {
		t.Fatal(err)
	}
	body := make([]byte, int(head[3])<<8|int(head[4]))
	if _, err := io.ReadFull(theirs, body); err != nil {
		t.Fatal(err)
	}
	return append(head, body...)
}

// records cuts the message in a record into records of n bytes.
func records(raw []byte, n int) []byte {
	var out []byte
	for body := raw[5:]; len(body) > 0; body = body[min(n, len(body)):] {
		piece := body[:min(n, len(body))]
		out = append(append(out, raw[0], raw[1], raw[2], byte(len(piece)>>8), byte(len(piece))), piece...)
	}
	return out
}

// built is a message with these extensions, for what no client sends.
func built(extensions ...[]byte) []byte {
	all := bytes.Join(extensions, nil)
	body := append([]byte{3, 3}, make([]byte, 32)...)
	body = append(body, 0, 0, 2, 0x13, 1, 1, 0, byte(len(all)>>8), byte(len(all)))
	body = append(body, all...)
	m := append([]byte{1, byte(len(body) >> 16), byte(len(body) >> 8), byte(len(body))}, body...)
	return records(append([]byte{22, 3, 1, 0, 0}, m...), recordMax)
}

func asks(names ...string) []byte {
	var list []byte
	for _, n := range names {
		list = append(append(list, 0, byte(len(n)>>8), byte(len(n))), n...)
	}
	return append([]byte{0, 0, byte((len(list) + 2) >> 8), byte(len(list) + 2), byte(len(list) >> 8), byte(len(list))}, list...)
}

func filler(n int) []byte {
	return append([]byte{0, 21, byte(n >> 8), byte(n)}, make([]byte, n)...)
}

func TestTheNameIsReadAndNothingElse(t *testing.T) {
	whole := hello(t, photos)
	yes, no := func() bool { return true }, func() bool { return false }
	for what, c := range map[string]struct {
		sent []byte
		long func() bool
		want string
	}{
		"a client":                     {whole, no, photos},
		"in records of one byte":       {records(whole, 1), yes, photos},
		"in records of 100":            {records(whole, 100), no, photos},
		"with more behind it":          {append(bytes.Clone(whole), "early"...), no, photos},
		"in capitals and with a dot":   {built(asks("Photos.Home.Example.ORG.")), no, photos},
		"after another extension":      {built(filler(9), asks(photos)), no, photos},
		"a long one":                   {built(filler(20000), asks(photos)), yes, photos},
		"a long one without a place":   {built(filler(20000), asks(photos)), no, ""},
		"one that is too long":         {built(filler(60000), filler(5480), asks(photos)), yes, ""},
		"without a name":               {hello(t, ""), no, ""},
		"without extensions":           {built(), no, ""},
		"an address":                   {built(asks("192.0.2.4")), no, ""},
		"another":                      {built(asks("[2001:db8::1]")), no, ""},
		"two dots":                     {built(asks(photos + "..")), no, ""},
		"one word":                     {built(asks("localhost")), no, ""},
		"with a line in it":            {built(asks("a.b\n{}")), no, ""},
		"with a zero in it":            {built(asks(photos + "\x00.org")), no, ""},
		"not in letters":               {built(asks("föto.example.org")), no, ""},
		"a wildcard":                   {built(asks("*.home.example.org")), no, ""},
		"empty":                        {built(asks("")), no, ""},
		"too long a name":              {built(asks(strings.Repeat("a.", 126) + "org")), no, ""},
		"two names":                    {built(asks(photos, "notes.home.example.org")), no, ""},
		"twice":                        {built(asks(photos), asks(photos)), no, ""},
		"half of it":                   {whole[:len(whole)-1], no, ""},
		"nothing":                      {nil, no, ""},
		"http":                         {[]byte("GET / HTTP/1.1\r\nHost: " + photos + "\r\n\r\n"), no, ""},
		"ssh":                          {[]byte("SSH-2.0-OpenSSH_9.9\r\n"), no, ""},
		"an alert":                     {[]byte{21, 3, 1, 0, 2, 1, 0}, no, ""},
		"an empty record":              {append([]byte{22, 3, 1, 0, 0}, whole...), no, ""},
		"another message":              {append([]byte{22, 3, 1, 0, 4}, 2, 0, 0, 0), no, ""},
		"one that says it is enormous": {append([]byte{22, 3, 1, 0, 4}, 1, 255, 255, 255), yes, ""},
	} {
		for how, r := range map[string]io.Reader{"whole": bytes.NewReader(c.sent), "in pieces": iotest.OneByteReader(bytes.NewReader(c.sent))} {
			name, seen, err := readHello(r, c.long)
			if name != c.want || (err == nil) != (c.want != "") {
				t.Errorf("%s, %s: %q, %v", what, how, name, err)
			}
			if err == nil && !bytes.HasPrefix(c.sent, seen) {
				t.Errorf("%s: what was read is not what was sent", what)
			}
		}
	}
}

// silentConn gives a server what a visitor sent, and drops what it answers.
type silentConn struct {
	net.Conn
	r io.Reader
}

func (c silentConn) Read(b []byte) (int, error)       { return c.r.Read(b) }
func (c silentConn) Write(b []byte) (int, error)      { return len(b), nil }
func (c silentConn) Close() error                     { return nil }
func (c silentConn) SetDeadline(time.Time) error      { return nil }
func (c silentConn) SetReadDeadline(time.Time) error  { return nil }
func (c silentConn) SetWriteDeadline(time.Time) error { return nil }

// The entrance and the door have to read the same name, or one could be asked for and another opened.
func FuzzHello(f *testing.F) {
	f.Add(hello(f, photos))
	f.Add(records(hello(f, photos), 50))
	f.Add(built(asks(photos)))
	f.Add(built(asks(photos, "a.b")))
	f.Add(built(filler(3), asks(photos+".")))
	f.Add([]byte("GET / HTTP/1.1\r\n"))
	f.Fuzz(func(t *testing.T, sent []byte) {
		kept := 0
		name, seen, err := readHello(bytes.NewReader(sent), func() bool { kept++; return true })
		if kept > 1 || len(seen) > helloLimit {
			t.Fatalf("%d bytes kept, asked %d times", len(seen), kept)
		}
		if err != nil {
			if name != "" {
				t.Fatalf("%q with %v", name, err)
			}
			return
		}
		if PlainName(name) != name || !bytes.HasPrefix(sent, seen) {
			t.Fatalf("%q", name)
		}
		door := ""
		stop := errors.New("read")
		_ = tls.Server(silentConn{r: bytes.NewReader(seen)}, &tls.Config{GetConfigForClient: func(h *tls.ClientHelloInfo) (*tls.Config, error) {
			door = h.ServerName
			return nil, stop
		}}).Handshake()
		if door != "" && PlainName(door) != name {
			t.Fatalf("the door reads %q and the entrance %q", door, name)
		}
	})
}

type place struct {
	*Entrance
	t    *testing.T
	at   string
	node net.Listener
	mu   sync.Mutex
	log  []string
}

func start(t *testing.T, change func(*Entrance)) *place {
	t.Helper()
	p := &place{t: t, Entrance: &Entrance{Node: filepath.Join(t.TempDir(), "node")}}
	p.Logf = func(f string, _ ...any) {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.log = append(p.log, f)
	}
	if change != nil {
		change(p.Entrance)
	}
	var err error
	if p.node, err = net.Listen("unix", p.Node); err != nil {
		t.Fatal(err)
	}
	at, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p.at = at.Addr().String()
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- p.Serve(ctx, at) }()
	t.Cleanup(func() {
		stop()
		_ = p.node.Close()
		if err := <-done; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	return p
}

func (p *place) come() net.Conn {
	p.t.Helper()
	c, err := net.Dial("tcp", p.at)
	if err != nil {
		p.t.Fatal(err)
	}
	p.t.Cleanup(func() { _ = c.Close() })
	return c
}

func (p *place) places() (all, reading, long int) {
	p.Entrance.mu.Lock()
	defer p.Entrance.mu.Unlock()
	return p.all, p.reading, p.long
}

func (p *place) until(what string, ok func() bool) {
	p.t.Helper()
	for range 500 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	p.t.Errorf("not in time: %s", what)
}

// closedWithoutAWord reads until the end, and nothing may come before it.
func closedWithoutAWord(t *testing.T, c net.Conn, what string) {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	b, err := io.ReadAll(c)
	if len(b) > 0 || os.IsTimeout(err) {
		t.Errorf("%s: %q, %v", what, b, err)
	}
}

func TestAVisitorReachesTheDoorAndTheEntranceReadsNothing(t *testing.T) {
	p := start(t, nil)
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	made := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{photos}, NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, made, made, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(der)
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	wishes := make(chan string, 1)
	go func() {
		c, err := p.node.Accept()
		if err != nil {
			return
		}
		read := bufio.NewReader(c)
		line, _ := read.ReadString('\n')
		wishes <- line
		s := tls.Server(silentReader{c, read}, &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}, MinVersion: tls.VersionTLS12})
		said, _ := io.ReadAll(s) // until the visitor has said everything
		_, _ = io.WriteString(s, "you said "+string(said))
		_ = s.Close()
	}()
	c := tls.Client(p.come(), &tls.Config{ServerName: photos, RootCAs: roots})
	_, _ = io.WriteString(c, "hello")
	if err := c.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if b, err := io.ReadAll(c); string(b) != "you said hello" {
		t.Errorf("%q, %v", b, err)
	}
	var w Wish
	if line := <-wishes; json.Unmarshal([]byte(line), &w) != nil || w != (Wish{Name: photos, From: netip.MustParseAddr("127.0.0.1")}) {
		t.Errorf("the node is told %q", line)
	}
	_ = c.Close()
	p.until("the place is free", func() bool { all, reading, _ := p.places(); return all+reading == 0 })
	if len(p.from) != 0 {
		t.Errorf("%v", p.from)
	}
}

type silentReader struct {
	net.Conn
	r io.Reader
}

func (c silentReader) Read(b []byte) (int, error) { return c.r.Read(b) }

func TestWhatIsNotTakenIsClosedWithoutAWord(t *testing.T) {
	p := start(t, func(e *Entrance) { e.patient = 300 * time.Millisecond })
	for what, sent := range map[string]string{"http": "GET / HTTP/1.1\r\n\r\n", "no name": string(hello(t, "")), "nothing": "", "half": string(hello(t, photos)[:100])} {
		c := p.come()
		_, _ = io.WriteString(c, sent)
		closedWithoutAWord(t, c, what)
	}
	// The node knows no such name.
	go func() {
		if c, err := p.node.Accept(); err == nil {
			_, _ = bufio.NewReader(c).ReadString('\n')
			_ = c.Close()
		}
	}()
	c := p.come()
	_, _ = c.Write(hello(t, "other.home.example.org"))
	closedWithoutAWord(t, c, "a name nobody has")
	// There is no node.
	_ = p.node.Close()
	for range 3 {
		c = p.come()
		_, _ = c.Write(hello(t, photos))
		closedWithoutAWord(t, c, "without a node")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.log) != 1 {
		t.Errorf("%d lines", len(p.log))
	}
}

func TestSlowVisitorsHoldLittle(t *testing.T) {
	p := start(t, nil)
	var held []net.Conn
	for range maxFromOne {
		held = append(held, p.come())
	}
	p.until("all are here", func() bool { all, reading, _ := p.places(); return all == maxFromOne && reading == maxFromOne })
	closedWithoutAWord(t, p.come(), "one too many from one address")
	// A few may be long.
	long := built(filler(20000), asks(photos))
	for _, c := range held[:maxLong+1] {
		_, _ = c.Write(long[:usualHello+100])
	}
	p.until("the last one is sent away", func() bool { all, _, n := p.places(); return n == maxLong && all == maxFromOne-1 })
	for _, c := range held {
		_ = c.Close()
	}
	p.until("their places are free", func() bool { all, reading, n := p.places(); return all+reading+n == 0 })
}

func TestVisitorsAreCountedByTheNetworkTheyComeFrom(t *testing.T) {
	e := &Entrance{}
	of := func(a string) netip.Prefix { return visitorOf(netip.MustParseAddr(a)) }
	if of("2001:db8::1") != of("2001:db8::ffff:0:0:2") || of("2001:db8::1") == of("2001:db8:0:1::1") || of("::ffff:192.0.2.1") != of("192.0.2.1") || of("192.0.2.1") == of("192.0.2.2") {
		t.Error("the wrong ones are counted together")
	}
	for range maxFromOne {
		if !e.take(of("192.0.2.1")) {
			t.Fatal("refused too early")
		}
	}
	if e.take(of("192.0.2.1")) || !e.take(of("192.0.2.2")) {
		t.Error("one visitor's places are not their own")
	}
	e.reading = maxReading
	if e.take(of("192.0.2.3")) {
		t.Error("more than there is memory for")
	}
	e.reading, e.all = 0, maxInAll
	if e.take(of("192.0.2.3")) {
		t.Error("more than all")
	}
}

func TestSilenceEndsAConnection(t *testing.T) {
	const idle = 200 * time.Millisecond
	pair := func() (net.Conn, net.Conn) {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = l.Close() }()
		a, err := net.Dial("tcp", l.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		b, err := l.Accept()
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = a.Close(), b.Close() })
		return a, b
	}
	visitor, one := pair()
	node, two := pair()
	ended := make(chan struct{})
	go func() { Pipe(one, two, idle); close(ended) }()
	// One side alone keeps both open, as a download does.
	read := bufio.NewReader(visitor)
	for range 6 {
		time.Sleep(idle / 2)
		_, _ = io.WriteString(node, "more\n")
		if line, err := read.ReadString('\n'); err != nil {
			t.Fatalf("%q %v", line, err)
		}
	}
	// It has finished, and still hears the other.
	_ = node.(*net.TCPConn).CloseWrite()
	if _, err := read.ReadByte(); err != io.EOF {
		t.Errorf("the end is not passed on: %v", err)
	}
	_, _ = io.WriteString(visitor, "bye\n")
	if line, err := bufio.NewReader(node).ReadString('\n'); line != "bye\n" {
		t.Errorf("%q %v", line, err)
	}
	select {
	case <-ended:
		t.Error("ended with one side open")
	default:
	}
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Error("silence goes on")
	}
	// A visitor that takes nothing holds its place no longer than that either.
	_, three := pair()
	source, four := pair()
	ended = make(chan struct{})
	go func() { Pipe(three, four, idle); close(ended) }()
	go func() { _, _ = io.Copy(source, endless{}) }()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Error("a visitor that takes nothing stays")
	}
}

type endless struct{}

func (endless) Read(b []byte) (int, error) { return len(b), nil }
