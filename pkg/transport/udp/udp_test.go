package udp

import (
	"net"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/transport"
)

func TestAPortThatIsTakenIsReplacedOnlyWhenAllowed(t *testing.T) {
	taken, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	port := uint16(taken.LocalAddr().(*net.UDPAddr).Port)
	for _, anyPort := range []bool{false, true} {
		m := transport.NewMux(transport.Config{AnyPort: anyPort, Logf: t.Logf}, []string{transport.UDP})
		_, actual, err := m.Open(port)
		switch {
		case !anyPort && err == nil:
			t.Error("a port that must be this one was replaced")
		case anyPort && (err != nil || actual == 0 || actual == port):
			t.Errorf("port %d, %v", actual, err)
		case m.UDPPort() != actual:
			t.Errorf("reports port %d, opened %d", m.UDPPort(), actual)
		}
		_ = m.Close()
	}
}
