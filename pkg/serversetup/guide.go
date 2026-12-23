package serversetup

import (
	"crypto/rand"
	"crypto/subtle"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
)

//go:embed guide.html
var guidePage []byte

// Guide is the page in the browser. Whoever holds the key can install and manage the server, so the key is in the
// part of the address that a browser sends to nobody, and every request has to carry it.
type Guide struct {
	installer *Installer
	key       string
}

// NewGuide makes a guide with a key of its own.
func NewGuide(i *Installer) (*Guide, error) {
	raw := make([]byte, 24)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	return &Guide{installer: i, key: base64.RawURLEncoding.EncodeToString(raw)}, nil
}

// Fragment is what the address of the page ends with.
func (g *Guide) Fragment() string { return "#" + g.key }

func (g *Guide) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'")
	if r.URL.Path == "/" && r.Method == http.MethodGet {
		h.Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(guidePage)
		return
	}
	if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Guide-Key")), []byte(g.key)) != 1 {
		answer(w, http.StatusUnauthorized, &Problem{Code: "no_key"})
		return
	}
	switch r.Method + " " + r.URL.Path {
	case "GET /api/status":
		answer(w, http.StatusOK, g.installer.Status())
	case "GET /api/suggest":
		answer(w, http.StatusOK, map[string]string{"home": HomeAddress()})
	case "POST /api/look":
		var s Settings
		if !read(w, r, &s) {
			return
		}
		found, err := g.installer.Look(r.Context(), s)
		reply(w, map[string]any{"findings": found}, err)
	case "POST /api/install":
		var in struct {
			Settings
			Account
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.Install(r.Context(), in.Settings, in.Account))
	case "GET /api/recovery":
		sheet, err := g.installer.Recovery()
		if err != nil {
			reply(w, nil, err)
			return
		}
		h.Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write(sheet)
	default:
		answer(w, http.StatusNotFound, &Problem{Code: "not_found"})
	}
}

func read(w http.ResponseWriter, r *http.Request, into any) bool {
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		answer(w, http.StatusUnsupportedMediaType, &Problem{Code: "bad_request"})
		return false
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(into); err != nil {
		answer(w, http.StatusBadRequest, &Problem{Code: "bad_request"})
		return false
	}
	return true
}

func reply(w http.ResponseWriter, body any, err error) {
	var p *Problem
	switch {
	case err == nil:
		answer(w, http.StatusOK, body)
	case errors.As(err, &p):
		answer(w, http.StatusConflict, p)
	default:
		log.Printf("The guide could not do what was asked: %v", err)
		answer(w, http.StatusInternalServerError, &Problem{Code: "failed", Detail: err.Error()})
	}
}

func answer(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}
