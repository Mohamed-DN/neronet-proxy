package main

import (
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
)

func TestStatusSaysWhetherTheExitAnswersAndWhyUDPWasLeft(t *testing.T) {
	s := &clientcore.State{
		Phase: clientcore.PhaseConnected, Transport: "wss", Method: clientcore.MethodWireGuardWSS,
		UDPFailedReason: "no_handshake", Exit: "milano", ExitStatus: clientcore.ExitNotAnswering,
	}
	out := statusText(s)
	for _, want := range []string{"UDP was left: no device answered", "exit:       milano (not answering: no recent WireGuard handshake with it)"} {
		if !strings.Contains(out, want) {
			t.Errorf("%q missing from:\n%s", want, out)
		}
	}
	s.ExitStatus = clientcore.ExitAnswering
	s.Transport, s.UDPFailedReason = "udp", ""
	out = statusText(s)
	if !strings.Contains(out, "(answering: it completed a WireGuard handshake recently)") || strings.Contains(out, "UDP was left") {
		t.Errorf("answering exit on UDP:\n%s", out)
	}
	s.ExitStatus = clientcore.ExitActive
	if out = statusText(s); !strings.Contains(out, "in the netmap, not checked yet") {
		t.Errorf("active exit:\n%s", out)
	}
}
