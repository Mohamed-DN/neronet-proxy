package control

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAwaitChange(t *testing.T) {
	for name, c := range map[string]struct {
		status      int
		body        string
		version     uint64
		unsupported bool
		fails       bool
	}{
		"a new version":          {200, `{"netmap_version":9}`, 9, false, false},
		"an older control plane": {404, `{"error":"not found"}`, 0, true, true},
		"the wait was ended":     {503, `{"error":"the wait was ended"}`, 0, false, true},
		"too many requests":      {429, `{}`, 0, false, true},
		"not JSON":               {200, `<html>`, 0, false, true},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v4/control/changes" {
				t.Errorf("%s: asked %s", name, r.URL.Path)
			}
			w.WriteHeader(c.status)
			_, _ = w.Write([]byte(c.body))
		}))
		version, err := NewClient(server.URL).AwaitChange(context.Background(), 7)
		server.Close()
		if version != c.version || (err != nil) != c.fails || errors.Is(err, ErrChangesUnsupported) != c.unsupported {
			t.Errorf("%s: %d, %v", name, version, err)
		}
	}
}
