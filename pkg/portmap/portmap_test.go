package portmap

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var loop = netip.MustParseAddr("127.0.0.1")

func TestMain(m *testing.M) {
	upnpWait = 500 * time.Millisecond
	os.Exit(m.Run())
}

// router is a home router on the loopback interface.
type router struct {
	t          *testing.T
	mu         sync.Mutex
	outside    string
	open       map[uint16]string // outside port: "client:port"
	leases     []uint32
	permanent  bool // knows only mappings without an end
	left       int  // what it says of the time an open port has left
	conflict   int  // refuses that many with "conflict"
	pmpSilent  bool
	pmpCode    uint16
	keeps      bool   // closes nothing
	loses      bool   // opens a port and does not say so
	pmpLonger  uint32 // seconds more than it was asked for
	location   string // instead of its own
	describing string // instead of the description
	calls      []string
	described  []string // what the entries are called
}

func (r *router) mapping(port uint16) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.open[port]
}

func (r *router) mappings() map[uint16]string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return maps.Clone(r.open)
}

func (r *router) natpmp() {
	c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(loop, 0)))
	if err != nil {
		r.t.Fatal(err)
	}
	before := natpmpPort
	natpmpPort = c.LocalAddr().(*net.UDPAddr).AddrPort().Port()
	r.t.Cleanup(func() { natpmpPort = before; _ = c.Close() })
	go func() {
		buf := make([]byte, 100)
		for {
			n, from, err := c.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			r.mu.Lock()
			if !r.pmpSilent {
				_, _ = c.WriteToUDPAddrPort(r.pmpAnswer(buf[:n]), from)
			}
			r.mu.Unlock()
		}
	}()
}

func (r *router) pmpAnswer(q []byte) []byte {
	out := []byte{0, 128 + q[1]}
	out = binary.BigEndian.AppendUint16(out, r.pmpCode)
	out = append(out, 0, 0, 0, 9)
	if q[1] == 0 {
		at := netip.MustParseAddr(r.outside).As4()
		return append(out, at[:]...)
	}
	in, port, lease := binary.BigEndian.Uint16(q[4:]), binary.BigEndian.Uint16(q[6:]), binary.BigEndian.Uint32(q[8:])
	if lease == 0 {
		for p, to := range r.open {
			if to == fmt.Sprintf("%s:%d", loop, in) {
				delete(r.open, p)
			}
		}
		port = 0
	} else {
		for r.open[port] != "" && r.open[port] != fmt.Sprintf("%s:%d", loop, in) {
			port++
		}
		r.open[port] = fmt.Sprintf("%s:%d", loop, in)
		r.leases = append(r.leases, lease)
	}
	out = binary.BigEndian.AppendUint16(out, in)
	out = binary.BigEndian.AppendUint16(out, port)
	if lease > 0 {
		lease += r.pmpLonger
	}
	return binary.BigEndian.AppendUint32(out, lease)
}

const description = `<?xml version="1.0"?><root xmlns="urn:schemas-upnp-org:device-1-0"><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
<serviceList><service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3</controlURL></service></serviceList>
<deviceList><device><deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></deviceList></device></deviceList></device></root>`

func (r *router) upnp() {
	web := httptest.NewServer(r)
	c, err := net.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(loop, 0)))
	if err != nil {
		r.t.Fatal(err)
	}
	before := ssdpPort
	ssdpPort = c.LocalAddr().(*net.UDPAddr).AddrPort().Port()
	r.t.Cleanup(func() { ssdpPort = before; _ = c.Close(); web.Close() })
	where := web.URL + "/root.xml"
	if r.location != "" {
		where = r.location
	}
	go func() {
		buf := make([]byte, 1000)
		for {
			n, from, err := c.ReadFromUDPAddrPort(buf)
			if err != nil {
				return
			}
			if strings.HasPrefix(string(buf[:n]), "M-SEARCH * HTTP/1.1\r\n") {
				_, _ = c.WriteToUDPAddrPort([]byte("HTTP/1.1 200 OK\r\nST: x\r\nLocation: "+where+"\r\n\r\n"), from)
			}
		}
	}()
}

func (r *router) ServeHTTP(w http.ResponseWriter, q *http.Request) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if q.URL.Path == "/root.xml" {
		if r.describing != "" {
			_, _ = io.WriteString(w, r.describing)
			return
		}
		_, _ = io.WriteString(w, description)
		return
	}
	if q.URL.Path != "/ctl/IPConn" {
		http.NotFound(w, q)
		return
	}
	_, action, _ := strings.Cut(strings.Trim(q.Header.Get("SOAPAction"), `"`), "#")
	r.calls = append(r.calls, action)
	in, _ := leaves(q.Body)
	refuse := func(code int) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = fmt.Fprintf(w, `<s:Envelope xmlns:s="x"><s:Body><s:Fault><detail><UPnPError><errorCode>%d</errorCode><errorDescription>no</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`, code)
	}
	port, _ := strconv.Atoi(in["NewExternalPort"])
	answer := ""
	switch action {
	case "GetExternalIPAddress":
		answer = "<NewExternalIPAddress>" + r.outside + "</NewExternalIPAddress>"
	case "GetSpecificPortMappingEntry":
		client, inner, ok := strings.Cut(r.open[uint16(port)], ":")
		if !ok {
			refuse(714)
			return
		}
		answer = "<NewInternalPort>" + inner + "</NewInternalPort><NewInternalClient>" + client + "</NewInternalClient><NewLeaseDuration>" + strconv.Itoa(r.left) + "</NewLeaseDuration>"
	case "AddPortMapping":
		lease, _ := strconv.Atoi(in["NewLeaseDuration"])
		r.described = append(r.described, in["NewPortMappingDescription"])
		if r.permanent && lease != 0 {
			refuse(725)
			return
		}
		if r.conflict > 0 {
			r.conflict--
			refuse(718)
			return
		}
		r.open[uint16(port)] = in["NewInternalClient"] + ":" + in["NewInternalPort"]
		r.leases = append(r.leases, uint32(lease))
		if r.loses {
			panic(http.ErrAbortHandler)
		}
	case "DeletePortMapping":
		if r.keeps {
			refuse(501)
			return
		}
		delete(r.open, uint16(port))
	}
	_, _ = fmt.Fprintf(w, `<s:Envelope xmlns:s="x"><s:Body><u:%sResponse xmlns:u="y">%s</u:%sResponse></s:Body></s:Envelope>`, action, answer, action)
}

func newRouter(t *testing.T) *router {
	return &router{t: t, left: 7000, outside: "8.8.4.4", open: map[uint16]string{}}
}

func ask(t *testing.T, wanted uint16) (*Mapping, error) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	return open(ctx, link{loop, loop}, 51820, wanted)
}

func TestNATPMPOpensRenewsAndCloses(t *testing.T) {
	r := newRouter(t)
	r.open[51820] = "192.168.1.9:51820" // another computer has the port
	r.natpmp()
	m, err := ask(t, 0)
	if err != nil {
		t.Fatal(err)
	}
	if m.External.String() != "8.8.4.4:51821" || m.Lease != Lease || m.With != "NAT-PMP" {
		t.Fatalf("got %+v", m)
	}
	if again, err := ask(t, m.External.Port()); err != nil || again.External != m.External {
		t.Fatalf("renewed to %+v, %v", again, err)
	}
	if err := m.Release(t.Context()); err != nil || r.mapping(51821) != "" || r.mapping(51820) == "" {
		t.Fatalf("after the release (%v) the router has %v", err, r.mappings())
	}
}

func TestNATPMPForLongerThanAsked(t *testing.T) {
	r := newRouter(t)
	r.pmpLonger = 1
	r.natpmp()
	if m, err := ask(t, 0); err == nil || len(r.mappings()) != 0 {
		t.Fatalf("got %+v, the router has %v", m, r.mappings())
	}
}

func TestUPnPOpensRenewsAndCloses(t *testing.T) {
	r := newRouter(t)
	r.pmpCode = 2 // not authorised: UPnP is tried
	r.natpmp()
	r.upnp()
	m, err := ask(t, 0)
	if err != nil {
		t.Fatal(err)
	}
	if m.External.String() != "8.8.4.4:51820" || m.Lease != Lease || m.With != "UPnP" || r.mapping(51820) != "127.0.0.1:51820" {
		t.Fatalf("got %+v, the router has %v", m, r.mappings())
	}
	if again, err := ask(t, m.External.Port()); err != nil || again.External != m.External {
		t.Fatalf("renewed to %+v, %v", again, err)
	}
	if err := m.Release(t.Context()); err != nil || len(r.mappings()) != 0 {
		t.Fatalf("after the release (%v) the router has %v", err, r.mappings())
	}
}

func TestUPnPLeavesThePortOfAnotherComputer(t *testing.T) {
	r := newRouter(t)
	r.open[51820] = "192.168.1.9:51820"
	r.conflict = 1
	r.upnp()
	m, err := ask(t, 0)
	if err != nil {
		t.Fatal(err)
	}
	if m.External.Port() < 20000 || r.mapping(51820) != "192.168.1.9:51820" || r.mapping(m.External.Port()) != "127.0.0.1:51820" {
		t.Fatalf("got %+v, the router has %v", m, r.mappings())
	}
}

// Everybody in the network can read what an entry is called: it does not say what runs on this computer.
func TestUPnPDoesNotNameTheProgram(t *testing.T) {
	r := newRouter(t)
	r.upnp()
	if _, err := ask(t, 0); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !slices.Equal(r.described, []string{"udp"}) {
		t.Fatalf("the entries are called %q", r.described)
	}
}

// The lease ended while this computer slept, and another one took the port.
func TestUPnPDoesNotCloseThePortOfAnotherComputer(t *testing.T) {
	r := newRouter(t)
	r.upnp()
	m, err := ask(t, 0)
	if err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	r.open[51820] = "192.168.1.9:51820"
	r.mu.Unlock()
	if err := m.Release(t.Context()); err != nil || r.mapping(51820) != "192.168.1.9:51820" {
		t.Fatalf("after the release (%v) the router has %v", err, r.mappings())
	}
}

// It takes the lease and keeps the port open all the same.
func TestUPnPThatForgetsTheLease(t *testing.T) {
	r := newRouter(t)
	r.left = 0
	r.upnp()
	m, err := ask(t, 0)
	var refused *Refused
	if !errors.As(err, &refused) || refused.Code != 725 || len(r.mappings()) != 0 {
		t.Fatalf("got %+v, %v, the router has %v", m, err, r.mappings())
	}
}

// What the router did not close is handed on, to be closed later.
func TestAPortThatIsStillOpenIsHandedOn(t *testing.T) {
	for name, set := range map[string]func(*router){
		"it forgets the end":   func(r *router) { r.left = 0 },
		"it has no address":    func(r *router) { r.outside = "192.168.0.2" },
		"its answer gets lost": func(r *router) { r.loses = true },
	} {
		r := newRouter(t)
		r.keeps = true
		set(r)
		r.upnp()
		m, err := ask(t, 0)
		var left *Unclosed
		if m != nil || !errors.As(err, &left) || len(r.mappings()) != 1 {
			t.Fatalf("%s: got %+v, %v, the router has %v", name, m, err, r.mappings())
		}
		if name == "it forgets the end" && left.Lease < 1000*time.Hour {
			t.Errorf("%s: remembered for %v only", name, left.Lease)
		}
		r.mu.Lock()
		r.keeps = false
		r.mu.Unlock()
		if err := left.Release(t.Context()); err != nil || len(r.mappings()) != 0 {
			t.Errorf("%s: %v, the router has %v", name, err, r.mappings())
		}
	}
}

// The port is in use, and one lost answer is no reason to close it.
func TestALostAnswerToARenewalClosesNothing(t *testing.T) {
	r := newRouter(t)
	r.upnp()
	if _, err := ask(t, 0); err != nil {
		t.Fatal(err)
	}
	r.mu.Lock()
	r.loses = true
	r.mu.Unlock()
	var left *Unclosed
	if m, err := ask(t, 0); !errors.As(err, &left) || len(r.mappings()) != 1 {
		t.Fatalf("got %+v, %v, the router has %v", m, err, r.mappings())
	}
}

func TestUPnPReadsADescriptionInLatin1(t *testing.T) {
	r := newRouter(t)
	r.describing = strings.Replace(strings.Replace(description, `"1.0"?>`, `"1.0" encoding="ISO-8859-1"?>`, 1), "<device>", "<device><friendlyName>Caf\xe9</friendlyName>", 1)
	r.upnp()
	if m, err := ask(t, 0); err != nil {
		t.Fatalf("got %+v, %v", m, err)
	}
}

// A port that never closes by itself is not opened.
func TestUPnPWithoutLeases(t *testing.T) {
	r := newRouter(t)
	r.permanent = true
	r.upnp()
	m, err := ask(t, 0)
	var refused *Refused
	if !errors.As(err, &refused) || refused.Code != 725 || len(r.mappings()) != 0 {
		t.Fatalf("got %+v, %v", m, err)
	}
}

// A router behind another one has no address that is reached from outside. The port is closed again.
func TestAnAddressThatIsNotPublicIsNoMapping(t *testing.T) {
	for _, outside := range []string{"192.168.0.2", "100.64.1.1", "0.0.0.0", "10.1.1.1", "127.0.0.1", "224.0.0.1", "198.18.0.1", "255.255.255.255"} {
		r := newRouter(t)
		r.outside = outside
		r.natpmp()
		m, err := ask(t, 0)
		r.mu.Lock()
		if err == nil || len(r.open) != 0 || len(r.leases) != 1 {
			t.Errorf("%s: got %+v, %v, the router has %v", outside, m, err, r.open)
		}
		r.mu.Unlock()
	}
}

func TestNoRouter(t *testing.T) {
	r := newRouter(t)
	r.pmpSilent = true
	r.natpmp()
	ssdpPort = natpmpPort // silent as well
	t.Cleanup(func() { ssdpPort = 1900 })
	if _, err := ask(t, 0); !errors.Is(err, ErrNoRouter) {
		t.Fatal(err)
	}
}

// Nothing but the router is connected to, whatever it says.
func TestUPnPTalksToTheRouterOnly(t *testing.T) {
	var reached atomic.Bool
	elsewhere := &http.Server{Handler: http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Store(true) })}
	at, err := net.Listen("tcp4", "127.0.0.2:0")
	if err != nil {
		t.Skip(err)
	}
	go func() { _ = elsewhere.Serve(at) }()
	defer elsewhere.Close()
	there := "http://" + at.Addr().String()

	for name, set := range map[string]func(*router){
		"its description is elsewhere": func(r *router) { r.location = there + "/root.xml" },
		"its service is elsewhere": func(r *router) {
			r.describing = strings.Replace(description, "/ctl/IPConn", there+"/ctl/IPConn", 1)
		},
		"its base is elsewhere": func(r *router) {
			r.describing = strings.Replace(description, "<device>", "<URLBase>"+there+"</URLBase><device>", 1)
		},
		"its description is a file":       func(r *router) { r.location = "file:///etc/passwd" },
		"its description is a name":       func(r *router) { r.location = "http://localhost/root.xml" },
		"its description has no end":      func(r *router) { r.describing = "<root>" + strings.Repeat("<device><deviceList>", 1<<16) },
		"its description is not XML":      func(r *router) { r.describing = "\x00\xff<<<" },
		"its description has no services": func(r *router) { r.describing = "<root><device></device></root>" },
	} {
		r := newRouter(t)
		set(r)
		r.upnp()
		if m, err := ask(t, 0); err == nil || reached.Load() || len(r.calls) != 0 {
			t.Errorf("%s: got %+v, reached %v, calls %v", name, m, reached.Load(), r.calls)
		}
	}
}

func TestARedirectionIsNotFollowed(t *testing.T) {
	client := link{loop, loop}.httpClient()
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) { http.Redirect(w, q, "/again", http.StatusFound) }))
	defer web.Close()
	if res, err := client.Get(web.URL); err == nil {
		_ = res.Body.Close()
		t.Fatal("followed")
	}
}

func TestOnlyAHomeRouterIsAsked(t *testing.T) {
	at := netip.MustParseAddr
	inside := link{at("192.168.1.1"), at("192.168.1.5")}
	for name, c := range map[string]struct {
		routes []link
		want   link
	}{
		"none":                  {nil, link{}},
		"a server's":            {[]link{{at("8.8.8.1"), at("8.8.8.2")}}, link{}},
		"a carrier's":           {[]link{{at("100.64.0.1"), at("100.64.0.2")}}, link{}},
		"a home's":              {[]link{inside}, inside},
		"a server's and a home": {[]link{{at("8.8.8.1"), at("8.8.8.2")}, inside}, inside},
	} {
		if got, err := home(c.routes, nil); got != c.want || (err == nil) != (c.want != link{}) {
			t.Errorf("%s: %v, %v", name, got, err)
		}
	}
}

func FuzzAnswers(f *testing.F) {
	f.Add([]byte(description))
	f.Add([]byte("HTTP/1.1 200 OK\r\nLocation: http://127.0.0.1/\r\n\r\n"))
	f.Fuzz(func(t *testing.T, b []byte) {
		header(string(b), "location")
		_, _ = leaves(strings.NewReader(string(b)))
	})
}
