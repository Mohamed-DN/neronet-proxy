package dns

import (
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func serviceServer() *Server {
	s := NewServer(Config{SingleAnswer: true})
	s.UpdateNetmap(control.NetmapSelf{OverlayIPv4: "100.64.0.1", Name: "gw", DNSName: "gw.casa.mesh"},
		[]control.NetmapPeer{
			{NodeID: "n", Name: "nas", DNSName: "nas.casa.mesh", AllowedIPs: []string{"100.64.0.10/32"}},
			// Somebody's device that calls itself like a service, and one like what every PC looks for.
			{NodeID: "m", Name: "bank", DNSName: "bank.casa.mesh", AllowedIPs: []string{"100.64.0.66/32"}},
			{NodeID: "w", Name: "wpad", DNSName: "wpad.casa.mesh", AllowedIPs: []string{"100.64.0.67/32"}},
		},
		&control.DNSConfig{SearchDomains: []string{"casa.mesh", "mesh"}, Services: []control.ServiceName{
			{Name: "files.casa.mesh", Address: "100.64.0.10", Protocol: "TCP", Port: 445},
			{Name: "photos.casa.mesh", Address: "100.64.0.10", Protocol: "TCP", Port: 2342},
			{Name: "Bank.casa.mesh", Address: "100.64.0.1", Protocol: "TCP", Port: 443},
			{Name: "wpad.casa.mesh", Address: "100.64.0.10", Protocol: "TCP", Port: 80},
			{Name: "www.google.com", Address: "100.64.0.10", Protocol: "TCP", Port: 443},
			{Name: "far.casa.mesh", Address: "8.8.8.8", Protocol: "TCP", Port: 443},
		}})
	return s
}

func TestAServiceNameLeadsToItsDeviceBeforeADeviceOfThatName(t *testing.T) {
	s := serviceServer()
	for name, want := range map[string]string{
		"files": "100.64.0.10", "files.casa.mesh": "100.64.0.10", "FILES.mesh": "100.64.0.10", "photos": "100.64.0.10",
		"bank": "100.64.0.1", "bank.casa.mesh": "100.64.0.1", "nas": "100.64.0.10",
		"wpad": "", "wpad.casa.mesh": "", "www.google.com": "", "www": "", "far": "",
	} {
		ips, err := s.Lookup(t.Context(), name)
		if want == "" {
			if err == nil {
				t.Errorf("%s has the address %v", name, ips)
			}
		} else if err != nil || len(ips) != 1 || !ips[0].Equal(netip.MustParseAddr(want).AsSlice()) {
			t.Errorf("%s: %v, %v; want %s", name, ips, err, want)
		}
	}
	if name, _ := s.lookupPTR("10.0.64.100.in-addr.arpa"); name != "nas.casa.mesh" {
		t.Errorf("the address of the device is called %q", name)
	}
}

func TestAServiceNameIsHiddenFromWhoMayNotOpenItsPort(t *testing.T) {
	s := serviceServer()
	// The device may open the files, on a NAS whose other service is not for it; and the gateway, whose service is not.
	files := func(a netip.Addr, d *Door) bool { return d == nil || d.Port == 445 }
	for _, qt := range []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA, dnsmessage.TypeTXT, dnsmessage.TypeALL, 65} {
		answer := func(name string) dnsmessage.Message {
			t.Helper()
			reply, forward := s.AnswerFor(packQuery(t, name, qt), files)
			var msg dnsmessage.Message
			if err := msg.Unpack(reply); err != nil || forward {
				t.Fatalf("%s: %v, forwarded %v", name, err, forward)
			}
			return msg
		}
		if got := answer("files.casa.mesh."); got.RCode != dnsmessage.RCodeSuccess {
			t.Errorf("type %v: files: %v", qt, got.RCode)
		}
		if got := answer("casa.mesh."); got.RCode != dnsmessage.RCodeSuccess || len(got.Answers) != 0 {
			t.Errorf("type %v: the ending itself: %v, %d answers", qt, got.RCode, len(got.Answers))
		}
		ghost := answer("ghost.casa.mesh.")
		for _, hidden := range []string{"photos.casa.mesh.", "bank.casa.mesh.", "photos."} {
			got := answer(hidden)
			if got.Header != ghost.Header || len(got.Answers)+len(got.Authorities)+len(got.Additionals) != 0 {
				t.Errorf("type %v: %s is told apart from a name that does not exist: %+v", qt, hidden, got)
			}
		}
	}
}

// A device with an exit has its bare names asked there. A hidden one must go the same way as an unknown one.
func TestAHiddenBareNameGoesToTheExitLikeAnUnknownOne(t *testing.T) {
	s := serviceServer()
	files := func(_ netip.Addr, d *Door) bool { return d != nil && d.Port == 445 }
	for _, qt := range []dnsmessage.Type{dnsmessage.TypeA, dnsmessage.TypeAAAA, dnsmessage.TypeTXT, dnsmessage.TypeALL, 65} {
		answer := func(name string) (dnsmessage.Header, bool) {
			reply, forward := s.AnswerForExit(packQuery(t, name, qt), files)
			var msg dnsmessage.Message
			if err := msg.Unpack(reply); err != nil || len(msg.Answers)+len(msg.Authorities)+len(msg.Additionals) != 0 {
				t.Fatalf("%s: %v, %+v", name, err, msg)
			}
			return msg.Header, forward
		}
		unknown, away := answer("ghost.")
		if !away {
			t.Errorf("type %v: an unknown bare name is not asked at the exit", qt)
		}
		for _, hidden := range []string{"photos.", "bank.", "nas."} {
			if header, forward := answer(hidden); header != unknown || forward != away {
				t.Errorf("type %v: %s: %+v, forwarded %v; unknown: %+v, %v", qt, hidden, header, forward, unknown, away)
			}
		}
	}
	if _, forward := s.AnswerForExit(packQuery(t, "files.", dnsmessage.TypeA), files); forward {
		t.Error("a name the device may open was asked outside")
	}
}
