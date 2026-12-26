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
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/localpage"
	"github.com/sovereign/proxy/v4/pkg/release"
)

//go:embed guide.html
var guideSource []byte

var guidePage = localpage.Build(guideSource)

// Guide is the page in the browser. Whoever holds the key can install and manage the server, so the key is in the
// part of the address that a browser sends to nobody, and every request has to carry it.
type Guide struct {
	installer *Installer
	key       string
	releases  release.Source

	mu     sync.Mutex
	ticket string // opens the download of a copy once; a link cannot carry the key in a header

	// Reopen starts the program that an update put in place of this one.
	Reopen func(path string) error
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
	localpage.Protect(h)
	if r.URL.Path == "/" && r.Method == http.MethodGet {
		h.Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(guidePage)
		return
	}
	if ticket, ok := strings.CutPrefix(r.URL.Path, "/copy/"); ok && r.Method == http.MethodGet {
		g.copy(w, r, ticket)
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
		answer(w, http.StatusOK, struct {
			Home string `json:"home"`
			HomeState
			Ways WaysState `json:"ways"`
		}{HomeAddress(), g.installer.HomeNetwork(), g.installer.Ways()})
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
	case "GET /api/old":
		// Without an engine there is no old server either; the check before an installation says what is wrong.
		found, err := g.installer.Old(r.Context())
		var p *Problem
		if errors.As(err, &p) {
			found, err = []Found{}, nil
		}
		reply(w, map[string]any{"servers": found}, err)
	case "POST /api/take-over":
		var in struct {
			Project string `json:"project"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.TakeOver(r.Context(), in.Project))
	case "POST /api/settle":
		reply(w, map[string]bool{"started": true}, g.installer.Settle(r.Context()))
	case "POST /api/upload":
		if r.Header.Get("Content-Type") != "application/octet-stream" {
			answer(w, http.StatusUnsupportedMediaType, &Problem{Code: "bad_request"})
			return
		}
		reply(w, map[string]bool{"taken": true}, g.installer.TakeCopy(r.Body))
	case "POST /api/restore":
		var in struct {
			Settings
			Sheet   string `json:"sheet"`
			Replace bool   `json:"replace"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.Restore(r.Context(), in.Settings, in.Sheet, in.Replace))
	case "POST /api/copy":
		reply(w, map[string]bool{"started": true}, g.installer.Copy(r.Context()))
	case "POST /api/ticket":
		g.mu.Lock()
		g.ticket = rand.Text()
		t := g.ticket
		g.mu.Unlock()
		answer(w, http.StatusOK, map[string]string{"path": "/copy/" + t})
	case "POST /api/update":
		var in struct {
			Forget bool `json:"forget"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.Update(r.Context(), in.Forget))
	case "POST /api/back":
		reply(w, map[string]bool{"started": true}, g.installer.GoBack(r.Context()))
	case "POST /api/close-access": // also while an update runs
		reply(w, map[string]bool{"closed": true}, g.installer.CloseAccess(r.Context()))
	case "POST /api/open-access":
		reply(w, map[string]bool{"started": true}, g.installer.OpenAccess(r.Context()))
	case "POST /api/home-network":
		var in struct {
			Open  bool `json:"open"`
			Whole bool `json:"whole"`
			// Programs are ports of this computer.
			Programs []uint16 `json:"programs"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.SetHomeNetwork(r.Context(), in.Open, in.Whole, in.Programs))
	case "POST /api/door":
		var in struct {
			Open bool `json:"open"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.SetDoor(r.Context(), in.Open))
	case "POST /api/exit":
		var in struct {
			Open bool `json:"open"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.SetExit(r.Context(), in.Open))
	case "POST /api/strict":
		var in struct {
			Open bool `json:"open"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.SetStrict(r.Context(), in.Open))
	case "POST /api/signed":
		var in struct {
			Open bool   `json:"open"`
			Key  string `json:"key"`
		}
		if !read(w, r, &in) {
			return
		}
		reply(w, map[string]bool{"started": true}, g.installer.SetSigned(r.Context(), in.Open, in.Key))
	case "GET /api/used":
		used, err := g.installer.Used(r.Context())
		reply(w, map[string]any{"ways": used}, err)
	case "POST /api/newer":
		g.newer(w, r)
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

// copy hands over the backups. The page made them a moment ago (POST /api/copy).
func (g *Guide) copy(w http.ResponseWriter, r *http.Request, ticket string) {
	g.mu.Lock()
	ok := g.ticket != "" && subtle.ConstantTimeCompare([]byte(ticket), []byte(g.ticket)) == 1
	if ok {
		g.ticket = ""
	}
	g.mu.Unlock()
	if !ok {
		answer(w, http.StatusUnauthorized, &Problem{Code: "no_key"})
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", `attachment; filename="neronet-backup-`+time.Now().Format(time.DateOnly)+`.tar"`)
	if err := g.installer.WriteCopy(r.Context(), w); err != nil {
		log.Printf("The copy of the backups is not complete: %v", err)
		panic(http.ErrAbortHandler) // so that the browser does not take half a file for a whole one
	}
}

// newer looks for a newer version of this program, only when the person asks: the request tells the download page that
// somebody has a NeroNet server. A version found is put in place of this one and started; it then offers to update the
// server.
func (g *Guide) newer(w http.ResponseWriter, r *http.Request) {
	m, err := g.releases.Newer(r.Context(), g.installer.Version)
	switch {
	case errors.Is(err, release.ErrNotNewer), errors.Is(err, release.ErrNoRelease), errors.Is(err, release.ErrNoReleaseKey):
		answer(w, http.StatusOK, map[string]string{"newer": ""})
		return
	case errors.Is(err, release.ErrNoConnection):
		reply(w, nil, &Problem{Code: "no_connection"})
		return
	case err != nil:
		reply(w, nil, err)
		return
	}
	path, err := replaceProgram(r.Context(), g.releases, m)
	if err == nil && g.Reopen != nil {
		err = g.Reopen(path)
	}
	reply(w, map[string]string{"newer": m.Version}, err)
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
