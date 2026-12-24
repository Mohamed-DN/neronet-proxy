package dns

import (
	"net/netip"
	"testing"

	"golang.org/x/net/dns/dnsmessage"

	"github.com/sovereign/proxy/v4/pkg/control"
)

func TestAServiceIsNamedAtItsAddressAndJudgedAtItsDevice(t *testing.T) {
	ask := func(s *Server, visible Visible) string {
		q := dnsmessage.Message{Questions: []dnsmessage.Question{{
			Name: dnsmessage.MustNewName("files.casa.neronet."), Type: dnsmessage.TypeA, Class: dnsmessage.ClassINET}}}
		b, _ := q.Pack()
		reply, _ := s.AnswerFor(b, visible)
		var m dnsmessage.Message
		if err := m.Unpack(reply); err != nil {
			t.Fatal(err)
		}
		if len(m.Answers) != 1 {
			return m.RCode.String()
		}
		return netip.AddrFrom4(m.Answers[0].Body.(*dnsmessage.AResource).A).String()
	}
	server := func(self string) *Server {
		s := NewServer(Config{SingleAnswer: true})
		s.UpdateNetmap(control.NetmapSelf{OverlayIPv4: self}, nil, &control.DNSConfig{SearchDomains: []string{"casa.neronet"},
			Services: []control.ServiceName{{Name: "files.casa.neronet", Address: "100.64.0.2", Protocol: "TCP", Port: 4451,
				At: "100.127.0.7", AtPort: 445}}})
		return s
	}
	may := func(target netip.Addr, d *Door) bool {
		return target == netip.MustParseAddr("100.64.0.2") && d != nil && d.Port == 4451
	}
	gateway, host := server("100.64.0.1"), server("100.64.0.2")
	for what, c := range map[string][2]string{
		"somebody who may open it":       {ask(gateway, may), "100.127.0.7"},
		"the same, asking the device":    {ask(host, may), "100.127.0.7"},
		"another computer for itself":    {ask(gateway, nil), "100.127.0.7"},
		"the computer with the program":  {ask(host, nil), "RCodeNameError"},
		"somebody who may not (gateway)": {ask(gateway, func(netip.Addr, *Door) bool { return false }), "RCodeNameError"},
		"somebody who may not (device)":  {ask(host, func(netip.Addr, *Door) bool { return false }), "RCodeNameError"},
	} {
		if c[0] != c[1] {
			t.Errorf("%s: %s, want %s", what, c[0], c[1])
		}
	}
}
