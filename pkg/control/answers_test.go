package control

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// A proxy or a tunnel in front of a home without power answers in its place (ADR 0085).
func TestAnswersAreOnlyThoseOfTheControlPlane(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		ours   bool
		body   string
		want   uint64
	}{
		{"a heartbeat", 200, true, `{"acknowledged":true}`, 1},
		{"a refusal", 401, true, `{"error":"no"}`, 1},
		{"an unknown node", 404, true, `{"error":"unknown"}`, 1},
		{"a database that is gone", 500, true, `{"error":"Internal Server Error"}`, 0},
		{"a foreign page", 200, false, `<html>`, 0},
		{"foreign JSON", 200, false, `{"acknowledged":true}`, 0},
		{"a foreign 404", 404, false, `<html>`, 0},
		{"a tunnel", 530, false, `error code: 1033`, 0},
		{"a proxy", 502, false, ``, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if tc.ours {
					w.Header().Set(answerHeader, "1")
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			c := NewClient(server.URL)
			_, _ = c.SendHeartbeat(t.Context(), "node", nil, 0, 0, 0, 0, false)
			if got := c.Answers(); got != tc.want {
				t.Errorf("%d answers, want %d", got, tc.want)
			}
		})
	}
}
