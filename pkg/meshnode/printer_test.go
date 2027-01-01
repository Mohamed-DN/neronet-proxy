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
