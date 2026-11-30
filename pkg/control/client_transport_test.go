package control

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestClientTransportIsOmittedUnlessSetAndRoundTrips(t *testing.T) {
	raw, err := json.Marshal(HeartbeatRequest{NodeID: "pk_0123456789abcdef"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "client_transport") {
		t.Errorf("an unset report is on the wire: %s", raw)
	}
	in := HeartbeatRequest{NodeID: "pk_0123456789abcdef", ClientTransport: &ClientTransport{
		Method: ClientMethodRelay, SinceUnix: 1700000000, UDPFailedReason: UDPFailedNoHandshake, ExitState: ExitStateNotAnswering,
	}}
	raw, _ = json.Marshal(in)
	for _, want := range []string{`"method":"relay"`, `"since_unix":1700000000`, `"udp_failed_reason":"no_handshake"`, `"exit_state":"not_answering"`} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("%s missing from %s", want, raw)
		}
	}
	var out HeartbeatRequest
	if err := json.Unmarshal(raw, &out); err != nil || *out.ClientTransport != *in.ClientTransport {
		t.Errorf("round trip: %+v %v", out.ClientTransport, err)
	}
}

// The wire schema bounds the strings instead of listing the values, so every value this build sends
// must fit the bound or an up-to-date console would drop the report.
func TestClientTransportValuesFitTheWireBounds(t *testing.T) {
	for _, v := range []string{ClientMethodUDP, ClientMethodRelay, UDPFailedNoHandshake, UDPFailedWentQuiet,
		UDPFailedNotAllowed, UDPFailedError, ExitStateWaiting, ExitStateActive, ExitStateAnswering, ExitStateNotAnswering} {
		if v == "" || len(v) > 32 {
			t.Errorf("%q is empty or longer than 32", v)
		}
		for _, c := range v {
			if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
				t.Errorf("%q has a character outside [a-z0-9_]", v)
			}
		}
	}
}
