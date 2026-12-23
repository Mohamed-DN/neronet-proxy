package bridge

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestEncryptedDNSFallsBackOnlyWhenItDoesNotAnswer(t *testing.T) {
	status, body := http.StatusOK, ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	defer server.Close()

	for _, tc := range []struct {
		name, host, body string
		status           int
		required         string
		clear, resolved  bool
	}{
		{"an address", "a.example.com", `{"Status":0,"Answer":[{"type":1,"TTL":60,"data":"192.0.2.1"}]}`, 200, "", false, true},
		{"no such name", "b.example.com", `{"Status":3}`, 200, "", false, false},
		{"no address", "c.example.com", `{"Status":0}`, 200, "", false, false},
		{"a failing resolver", "d.example.com", `{"Status":2}`, 200, "", true, true},
		{"a blocked resolver", "e.example.com", ``, 503, "", true, true},
		{"a blocked resolver, encryption required", "f.example.com", ``, 503, "true", false, false},
		{"encryption required, in other words", "g.example.com", ``, 503, " Yes ", false, false},
		{"encryption not required, in other words", "h.example.com", ``, 503, "off", true, true},
		{"a local name", "nas.lan", `{"Status":3}`, 200, "true", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("SOVEREIGN_REQUIRE_DOH", tc.required)
			status, body = tc.status, tc.body
			asked := false
			r := NewDoHResolver([]string{server.URL})
			r.system = func(context.Context, string, string) ([]net.IP, error) {
				asked = true
				return []net.IP{net.IPv4(192, 0, 2, 9)}, nil
			}
			ips, err := r.ResolveIPs(context.Background(), tc.host)
			if asked != tc.clear {
				t.Errorf("asked in the clear: %v, want %v", asked, tc.clear)
			}
			if (err == nil && len(ips) > 0) != tc.resolved {
				t.Errorf("got %v, %v", ips, err)
			}
		})
	}
}
