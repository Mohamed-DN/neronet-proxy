package control

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

func TestTheStandInSeesNoTicketForHome(t *testing.T) {
	status, seen := http.StatusOK, 0
	var elsewhere *httptest.Server
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen++
		body, _ := io.ReadAll(r.Body)
		all := string(body)
		for name, values := range r.Header {
			all += name + strings.Join(values, " ")
		}
		if strings.Contains(all, "nnt1_") || strings.Contains(all, "fleet-token") {
			t.Errorf("the stand-in was shown %s", all)
		}
		if r.URL.Path != "/v1/beat" || r.Header.Get("Authorization") != "Bearer nso1_"+strings.Repeat("ab", 32) {
			t.Errorf("asked %s with %q", r.URL.Path, r.Header.Get("Authorization"))
		}
		if status == http.StatusTemporaryRedirect {
			w.Header().Set("Location", elsewhere.URL)
		}
		w.Header().Set(answerHeader, "1")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(standin.Envelope{Payload: "e30=", Signature: "00"})
	}))
	defer server.Close()
	elsewhere = httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a redirect was followed") }))
	defer elsewhere.Close()

	c := NewClient("https://home.example")
	c.SetAuthToken("fleet-token")
	c.setCredential("nnt1_secret")
	where := StandIn{URL: server.URL + "/", Credential: "nso1_" + strings.Repeat("ab", 32)}
	if e, err := c.AskStandIn(t.Context(), &where, standin.BeatRequest{NodeID: "n"}); err != nil || e.Payload != "e30=" {
		t.Fatalf("%+v, %v", e, err)
	}
	status = http.StatusServiceUnavailable
	if _, err := c.AskStandIn(t.Context(), &where, standin.BeatRequest{}); !errors.Is(err, ErrNotStandingIn) {
		t.Errorf("without a grant: %v", err)
	}
	status = http.StatusTemporaryRedirect
	if _, err := c.AskStandIn(t.Context(), &where, standin.BeatRequest{}); err == nil {
		t.Error("a redirect passed for an answer")
	}
	if c.Answers() != 0 {
		t.Error("the stand-in's answer counts as the control plane's")
	}
	asked := seen
	for name, bad := range map[string]StandIn{
		"home's credential": {URL: server.URL, Credential: "nnt1_" + strings.Repeat("ab", 32)},
		"none":              {URL: server.URL},
		"plain http":        {URL: "http://oracle.example", Credential: where.Credential},
	} {
		if _, err := c.AskStandIn(t.Context(), &bad, standin.BeatRequest{}); err == nil || seen != asked {
			t.Errorf("%s: asked all the same (%v)", name, err)
		}
	}
}
