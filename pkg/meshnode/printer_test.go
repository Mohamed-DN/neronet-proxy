package meshnode

import (
	"context"
	"encoding/binary"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// ippAnswer is an answer of a printer. A value of one byte is a yes or no, a name that is empty one more value.
func ippAnswer(pairs ...string) []byte {
	b := []byte{2, 0, 0, 0, 0, 0, 0, 1, ippOperationGroup, ippPrinterGroup}
	for i := 0; i < len(pairs); i += 2 {
		tag := byte(ippKeyword)
		if len(pairs[i+1]) == 1 {
			tag = ippBoolean
		}
		for n, part := range []string{pairs[i], pairs[i+1]} {
			if n == 0 {
				b = append(b, tag)
			}
			b = append(binary.BigEndian.AppendUint16(b, uint16(len(part))), part...)
		}
	}
	return append(b, ippEnd)
}

var laser = []string{
	"printer-make-and-model", "Acme\x1b Laser 9", "printer-uuid", "urn:uuid:0f2c", "document-format-supported", "application/pdf",
	"", "image/urf", "", "application/x-own", "urf-supported", "V1.4", "", "W8", "", "DM1", "color-supported", "\x00", "sides-supported",
	"one-sided", "", "two-sided-long-edge", "printer-more-info", "http://192.168.7.20/",
}

func printerAt(t *testing.T, path string, answer []byte) func(context.Context) (net.Conn, error) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked, _ := io.ReadAll(r.Body)
		if r.Method != http.MethodPost || r.URL.Path != path || r.Header.Get("Content-Type") != "application/ipp" || !strings.Contains(string(asked), "ipp://192.168.7.20:631"+path) {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(answer)
	}))
	t.Cleanup(srv.Close)
	return func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
}

var inTheStudy = control.LANShare{Port: 631, Host: "192.168.7.20", HostPort: 631}

func TestAPrinterSaysWhatItCanDo(t *testing.T) {
	for _, path := range printerPaths {
		txt, err := askPrinter(t.Context(), inTheStudy, printerAt(t, "/"+path, ippAnswer(laser...)))
		want := []string{"txtvers=1", "qtotal=1", "rp=" + path, "ty=Acme Laser 9", "product=(Acme Laser 9)", "pdl=image/urf,application/pdf",
			"URF=V1.4,W8,DM1", "UUID=0f2c", "Color=F", "Duplex=T"}
		if err != nil || !slices.Equal(txt, want) {
			t.Errorf("%s: %q, %v", path, txt, err)
		}
	}
}

func TestWhatIsNoPrinterForAPhoneIsNone(t *testing.T) {
	long := strings.Repeat("x", 60_000)
	whole := ippAnswer(laser...)
	refused := slices.Clone(whole)
	refused[2] = 4
	for what, answer := range map[string][]byte{
		"nothing": nil, "a web page": []byte("<html><body>Sign in</body></html>"), "a no": refused, "cut off": whole[:len(whole)-1],
		"without the format of phones": ippAnswer("document-format-supported", "application/pdf", "urf-supported", "V1.4"),
		"without what it does with it": ippAnswer("document-format-supported", "image/urf"),
		"a length beyond the end":      append(slices.Clone(whole[:10]), ippKeyword, 0xff, 0xff, 'x'),
	} {
		if txt, err := askPrinter(t.Context(), inTheStudy, printerAt(t, "/ipp/print", answer)); err == nil {
			t.Errorf("%s: %q", what, txt)
		}
	}
	// One that says too much is cut down to what a record can hold.
	txt, err := askPrinter(t.Context(), inTheStudy, printerAt(t, "/ipp/print", ippAnswer(
		"printer-make-and-model", long, "printer-location", long, "document-format-supported", "image/urf", "urf-supported", "V1.4")))
	if err != nil || slices.ContainsFunc(txt, func(s string) bool { return len(s) > maxPrinterText }) || len(strings.Join(txt, "")) > maxPrinterTXT+100 {
		t.Errorf("%d texts, %v", len(txt), err)
	}
}

// What means harm must not keep this node busy, or make it keep much.
func TestAPrinterThatSaysFarTooMuchCostsNothing(t *testing.T) {
	flood := []string{"document-format-supported", "image/urf", "urf-supported", "V1.4"}
	for range 3 {
		flood = append(flood, "", strings.Repeat("\u00e8", 65_535/2))
	}
	for range 5_000 {
		flood = append(flood, "", "W8")
	}
	raw := ippAnswer(flood...)
	began := time.Now()
	txt, err := askPrinter(t.Context(), inTheStudy, printerAt(t, "/ipp/print", raw))
	if took := time.Since(began); err != nil || took > time.Second {
		t.Errorf("%d texts after %v, %v", len(txt), took, err)
	}
	a, err := readIPP(raw)
	if kept := len(strings.Join(a["urf-supported"], "")); err != nil || len(a["urf-supported"]) != maxPrinterValues || kept > 4*maxPrinterValue {
		t.Errorf("%d values, %d bytes, %v", len(a["urf-supported"]), kept, err)
	}
	if got := plainText(strings.Repeat("\u00e8", 70) + "x"); got != strings.Repeat("\u00e8", 50) {
		t.Errorf("cut to %q", got)
	}
	if got := plainText("a" + strings.Repeat("\u00e8", 70)); got != "a"+strings.Repeat("\u00e8", 49) {
		t.Errorf("cut to %q", got)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Much", strings.Repeat("x", 100<<10))
		_, _ = w.Write(ippAnswer(laser...))
	}))
	t.Cleanup(srv.Close)
	if txt, err := askPrinter(t.Context(), inTheStudy, func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}); err == nil {
		t.Errorf("headers of 100 KB: %q", txt)
	}
}

func FuzzReadIPP(f *testing.F) {
	f.Add(ippAnswer(laser...))
	f.Fuzz(func(t *testing.T, raw []byte) {
		if a, err := readIPP(raw); err == nil {
			_, _ = printerTXT("ipp/print", a)
		}
	})
}

// What a printer said stays while it sleeps, and goes with the service.
func TestAPrinterIsKnownWhileItIsOpen(t *testing.T) {
	var asleep atomic.Bool
	reach := printerAt(t, "/ipp/print", ippAnswer(laser...))
	l := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.7.0/24")}, netip.MustParseAddr("127.0.0.1"),
		func(string, string) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }, func(netip.Addr, uint16) bool { return true })
	l.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
		if asleep.Load() {
			return nil, io.EOF
		}
		return reach(ctx)
	}
	ctx, stop := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { l.run(ctx); close(done) }()
	t.Cleanup(func() { stop(); <-done })
	l.add([]control.LANShare{inTheStudy})
	for end := time.Now().Add(5 * time.Second); l.printer(631) == nil && time.Now().Before(end); {
		time.Sleep(10 * time.Millisecond)
	}
	if l.printer(631) == nil {
		t.Fatal("the printer is not known")
	}
	asleep.Store(true)
	l.mu.Lock()
	l.printers[inTheStudy] = printer{txt: l.printers[inTheStudy].txt} // long ago
	l.mu.Unlock()
	l.lookAtPrinter(ctx, inTheStudy)
	if l.printer(631) == nil {
		t.Error("forgotten while it sleeps")
	}
	if l.printer(445) != nil {
		t.Error("another port is no printer")
	}
	l.keep(nil)
	if l.printer(631) != nil {
		t.Error("still known without the service")
	}
}

// What answers and is no printer is left alone for as long as a printer, and one that only starts is not.
func TestANoIsRememberedAndTroubleIsNot(t *testing.T) {
	var asked atomic.Int32
	var status, other atomic.Int32
	trouble := ippAnswer(laser...)
	trouble[2] = 5
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		says := status.Load()
		if r.URL.Path == "/ipp" {
			says = other.Load()
		}
		switch says {
		case 0x0500:
			_, _ = w.Write(trouble)
		default:
			w.WriteHeader(int(says))
		}
	}))
	t.Cleanup(srv.Close)
	for _, c := range []struct{ status, other, asked int32 }{
		{http.StatusNotFound, http.StatusNotFound, 2},
		{http.StatusServiceUnavailable, http.StatusServiceUnavailable, 4},
		{0x0500, 0x0500, 4},
		{http.StatusServiceUnavailable, http.StatusNotFound, 4},
		{http.StatusNotFound, 0x0500, 4},
	} {
		l := newLANShares([]netip.Prefix{netip.MustParsePrefix("192.168.7.0/24")}, netip.MustParseAddr("127.0.0.1"),
			func(string, string) (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }, func(netip.Addr, uint16) bool { return true })
		l.dial = func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
		}
		l.open[inTheStudy] = &lanShare{}
		status.Store(c.status)
		other.Store(c.other)
		asked.Store(0)
		for range 2 {
			l.lookAtPrinter(t.Context(), inTheStudy)
		}
		if asked.Load() != c.asked || l.printer(631) != nil {
			t.Errorf("%d and %d: asked %d times, %q", c.status, c.other, asked.Load(), l.printer(631))
		}
	}
}
