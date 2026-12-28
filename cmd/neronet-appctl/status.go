package main

import (
	"fmt"
	"sort"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
)

// statusText is the state in words: what a person asks with `neronet-appctl status`. The transport line says
// how the packets travel now, which is the one thing the connection method alone does not tell when a network
// blocks UDP.
func statusText(s *clientcore.State) string {
	var b strings.Builder
	fmt.Fprintf(&b, "phase:      %s\n", s.Phase)
	if s.Phase == clientcore.PhaseConnected {
		transport := s.Transport
		switch transport {
		case "udp":
			transport = "udp (direct)"
		case "wss":
			transport = "wss (WireGuard inside TLS to a relay, port 443; UDP is not in use)"
		case "":
			transport = "unknown"
		}
		if s.TransportUnverified {
			transport += " - no other device has answered over it yet"
		}
		if s.UDPFailedReason != "" {
			transport += "; UDP was left: " + udpReasonText(s.UDPFailedReason)
		}
		fmt.Fprintf(&b, "transport:  %s\n", transport)
		fmt.Fprintf(&b, "method:     %s\n", s.Method)
	}
	if s.NodeID != "" {
		fmt.Fprintf(&b, "device:     %s (%s)\n", s.NodeID, s.Overlay)
	}
	if s.Exit != "" {
		fmt.Fprintf(&b, "exit:       %s (%s)\n", s.Exit, exitText(s))
	}
	fmt.Fprintf(&b, "killswitch: %s\n", killSwitchText(s.KillSwitch))
	if s.Message != "" {
		fmt.Fprintf(&b, "note:       %s\n", s.Message)
	}
	for _, m := range sortedMethods(s.Skipped) {
		fmt.Fprintf(&b, "skipped:    %s: %s\n", m, s.Skipped[m])
	}
	for _, m := range sortedMethods(s.Failed) {
		fmt.Fprintf(&b, "failed:     %s: %s\n", m, s.Failed[m])
	}
	return b.String()
}

func sortedMethods(m map[clientcore.Method]string) []clientcore.Method {
	out := make([]clientcore.Method, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// exitText says what the exit's state means; "active" is only that the exit is in the netmap.
func exitText(s *clientcore.State) string {
	if s.ExitGone {
		return "gone: it is offered no more; nothing leaves until another exit, or none, is chosen"
	}
	switch s.ExitStatus {
	case clientcore.ExitAnswering:
		return "answering: it completed a WireGuard handshake recently"
	case clientcore.ExitNotAnswering:
		return "not answering: no recent WireGuard handshake with it"
	case clientcore.ExitActive:
		return "in the netmap, not checked yet"
	case clientcore.ExitWaiting:
		return "waiting: not in the netmap yet"
	}
	return s.ExitStatus
}

// udpReasonText is the reason UDP was left, in words.
func udpReasonText(reason string) string {
	switch reason {
	case "no_handshake":
		return "no device answered over it when connecting"
	case "went_quiet":
		return "it worked, then no device answered for a long time"
	case "not_allowed":
		return "the console does not allow it for this device"
	case "error":
		return "it failed"
	}
	return reason
}

// killSwitchText says "unsupported" in words where it matters: a tunnel with no interface (netstack mode) has
// no kill switch, and a status that said "off" would let a person think there is one that is merely not armed.
func killSwitchText(k clientcore.KillSwitchState) string {
	if k == clientcore.KillSwitchUnknown {
		return "unsupported - this tunnel has no kill switch (it needs the whole-computer mode): if it is down, traffic leaves the normal way"
	}
	return string(k)
}
