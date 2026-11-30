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
