package dns

import (
	"net/netip"
	"reflect"
	"strings"
	"testing"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func printerServer() *Server {
	s := NewServer(Config{SingleAnswer: true})
	s.SetPrinters(func(port uint16) []string {
		return map[uint16][]string{631: {"rp=ipp/print", "URF=V1.4"}, 20001: {"rp=ipp/print", "URF=V1.5"}}[port]
	})
	s.UpdateNetmap(control.NetmapSelf{OverlayIPv4: "100.64.0.1", Name: "gw", DNSName: "gw.casa.mesh"}, nil,
		&control.DNSConfig{SearchDomains: []string{"casa.mesh", "mesh"}, Services: []control.ServiceName{
			{Name: "study.casa.mesh", Address: "100.64.0.1", Protocol: "TCP", Port: 631},
			{Name: "attic.casa.mesh", Address: "100.64.0.1", Protocol: "TCP", Port: 20001, At: "100.127.0.9", AtPort: 631},
			{Name: "photos.casa.mesh", Address: "100.64.0.1", Protocol: "TCP", Port: 2342},
			// The same port at somebody else is not the printer of this computer.
			{Name: "other.casa.mesh", Address: "100.64.0.10", Protocol: "TCP", Port: 631},
		}})
	return s
}

func found(t *testing.T, s *Server, name string, kind dnsmessage.Type, visible Visible) (out []string, code dnsmessage.RCode) {
	t.Helper()
	reply, forward := s.AnswerForExit(packQuery(t, name, kind), visible)
	var msg dnsmessage.Message
	if err := msg.Unpack(reply); err != nil || forward {
		t.Fatalf("%s: %v, forwarded %v", name, err, forward)
	}
	for _, a := range msg.Answers {
		switch b := a.Body.(type) {
		case *dnsmessage.PTRResource:
			out = append(out, b.PTR.String())
		case *dnsmessage.SRVResource:
			out = append(out, b.Target.String()+" "+string(rune('0'+b.Port%10)))
		case *dnsmessage.TXTResource:
			out = append(out, b.TXT...)
		case *dnsmessage.AResource:
			out = append(out, netip.AddrFrom4(b.A).String())
		}
	}
	return out, msg.RCode
}

func TestAPhoneFindsThePrintersThatItMayOpen(t *testing.T) {
	s := printerServer()
	all := func(netip.Addr, *Door) bool { return true }
	attic := func(_ netip.Addr, d *Door) bool { return d != nil && d.Port == 20001 }
	for _, c := range []struct {
		name    string
		kind    dnsmessage.Type
		visible Visible
		want    []string
	}{
		{"lb._dns-sd._udp.casa.mesh.", dnsmessage.TypePTR, all, []string{"casa.mesh."}},
		{"b._dns-sd._udp.mesh.", dnsmessage.TypePTR, all, []string{"mesh."}},
		{"_services._dns-sd._udp.casa.mesh.", dnsmessage.TypePTR, all, []string{"_ipp._tcp.casa.mesh."}},
		{"_universal._sub._ipp._tcp.casa.mesh.", dnsmessage.TypePTR, all, []string{"attic._ipp._tcp.casa.mesh.", "study._ipp._tcp.casa.mesh."}},
		{"_IPP._TCP.casa.mesh.", dnsmessage.TypePTR, attic, []string{"attic._ipp._tcp.casa.mesh."}},
		{"attic._ipp._tcp.casa.mesh.", dnsmessage.TypeSRV, attic, []string{"attic.casa.mesh. 1"}},
		{"attic._ipp._tcp.casa.mesh.", dnsmessage.TypeTXT, attic, []string{"rp=ipp/print", "URF=V1.5"}},
		{"attic._ipp._tcp.casa.mesh.", dnsmessage.TypeA, attic, nil},
		{"attic.casa.mesh.", dnsmessage.TypeA, attic, []string{"100.127.0.9"}},
	} {
		if got, code := found(t, s, c.name, c.kind, c.visible); code != dnsmessage.RCodeSuccess || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s %v: %v %v, want %v", c.name, c.kind, code, got, c.want)
		}
	}
}

// Whoever may not open a printer hears of it as little as of one that is not there.
func TestAPrinterThatIsNotForTheAskerIsNotToldOf(t *testing.T) {
	s := printerServer()
	nobody := func(netip.Addr, *Door) bool { return false }
	attic := func(_ netip.Addr, d *Door) bool { return d != nil && d.Port == 20001 }
	for _, c := range []struct {
		name    string
		visible Visible
	}{
		{"_ipp._tcp.casa.mesh.", nobody}, {"lb._dns-sd._udp.casa.mesh.", nobody}, {"_services._dns-sd._udp.casa.mesh.", nobody},
		{"_universal._sub._ipp._tcp.casa.mesh.", nobody},
		{"study._ipp._tcp.casa.mesh.", attic}, {"photos._ipp._tcp.casa.mesh.", attic}, {"other._ipp._tcp.casa.mesh.", nil},
		{"ghost._ipp._tcp.casa.mesh.", attic}, {"_smb._tcp.casa.mesh.", attic}, {"x.attic._ipp._tcp.casa.mesh.", attic},
	} {
		for _, kind := range []dnsmessage.Type{dnsmessage.TypePTR, dnsmessage.TypeSRV, dnsmessage.TypeTXT, dnsmessage.TypeALL} {
			if got, code := found(t, s, c.name, kind, c.visible); code != dnsmessage.RCodeNameError || len(got) > 0 {
				t.Errorf("%s %v: %v %v", c.name, kind, code, got)
			}
		}
	}
	if reply, forward := s.AnswerFor(packQuery(t, "_ipp._tcp.example.org.", dnsmessage.TypePTR), nil); !forward || strings.Contains(string(reply), "attic") {
		t.Error("the printers of another network are asked for there")
	}
}
