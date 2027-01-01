package main

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/localpage"
	"github.com/sovereign/proxy/v4/pkg/membership"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// pagePort is where the console leads the owner's browser with the list to sign. The console knows this number
// (console/frontend/src/services/signing.ts).
const pagePort = "7643"

//go:embed page.html
var pageSource []byte

var pageHTML = localpage.Build(pageSource)

// signPage is the owner's key and lists as a page. It talks to nobody: the browser brings the list and takes the signed one
// back, both in the part of an address that is sent to no server. Whoever else can reach it on this computer needs the
// passphrase to sign anything.
type signPage struct {
	dir  string
	now  func() time.Time
	host string // what the page answers to; empty is the address the console knows
	end  func() // ends the program

	secret []byte // proves to a second start that this page is the owner's
	word   string // what the page this program opened asks for the given file with

	mu      sync.Mutex
	given   *givenList // the file the program was opened with, for the page to take once
	quiet   int        // minutes without a word from the page
	shown   *proposal  // what the page shows, and so all that can be signed
	shownID string
}

var errPortTaken = errors.New("another program has port " + pagePort)

type pageProblem struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

func (p *pageProblem) Error() string { return p.Code + " " + p.Detail }

// givenList is a list of devices from a file. What is no list stays null, and the page says so.
type givenList struct {
	List json.RawMessage `json:"list"`
}

// quietMinutes is how long the program waits for a page that was closed. An open page says every minute that it is there.
// Signing leads back to the console, and from there often to another list.
const quietMinutes = 30

// openPage shows the page, with the file the program was opened with, until the page is done with it.
func openPage(files ...string) error {
	dir, err := keyDir()
	if err != nil {
		return err
	}
	s := &signPage{dir: dir, now: time.Now}
	if len(files) > 0 {
		s.given = readGiven(files)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:"+pagePort)
	if err != nil && s.given != nil {
		// The page that is open may show another list. This one gets a page of its own, and no program hands a list to another.
		listener, err = net.Listen("tcp4", "127.0.0.1:0")
	}
	if err != nil {
		// Twice, because the first may have started in the same moment and have no secret yet.
		for range 2 {
			if host := "127.0.0.1:" + pagePort; isOurs(dir, host) {
				return openBrowser("http://" + host + "/")
			}
			time.Sleep(time.Second)
		}
		return fmt.Errorf("%w: %w", errPortTaken, err)
	}
	s.host = listener.Addr().String()
	address := "http://" + s.host + "/"
	if s.host == "127.0.0.1:"+pagePort {
		if s.secret, err = newProof(dir); err != nil {
			log.Print("a second start will not find this one: ", err)
		}
		defer func() { _ = os.Remove(proofPath(dir)) }()
	}
	fmt.Printf("\nNeroNet: the owner's signature. The page is open at\n\n  %s\n\nIt ends by itself half an hour after the page is closed, or with Ctrl+C.\n", address)
	opened := address
	if s.given != nil {
		s.word = rand.Text()
		opened += "#open=" + s.word
	}
	if err := openBrowser(opened); err != nil {
		_ = listener.Close()
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	s.end = stop
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		minute := time.NewTicker(time.Minute)
		defer minute.Stop()
		for ctx.Err() == nil {
			select {
			case <-ctx.Done():
			case <-minute.C:
				// Counted, not read from a clock: a computer that slept all night has not waited for the page.
				if s.waited() {
					stop()
				}
			}
		}
		last, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(last)
	}()
	if err := srv.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	<-ctx.Done()
	return nil
}

// waited counts a minute, and says whether the page has been silent for too many.
func (s *signPage) waited() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.quiet++
	return s.quiet > quietMinutes
}

func readGiven(files []string) *givenList {
	if len(files) == 1 && isDeviceExport(files[0]) {
		if data, err := os.ReadFile(files[0]); err == nil {
			return &givenList{List: data}
		}
	}
	return &givenList{}
}

func openBrowser(address string) error {
	command, args := "xdg-open", []string{address}
	switch runtime.GOOS {
	case "windows":
		command, args = "rundll32", []string{"url.dll,FileProtocolHandler", address}
	case "darwin":
		command = "open"
	}
	if exec.Command(command, args...).Start() != nil {
		say(words().noBrowser + " " + address)
	}
	return nil
}

func (s *signPage) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	localpage.Protect(w.Header())
	// A name that somebody points at this computer does not make their page part of this one.
	host := s.host
	if host == "" {
		host = "127.0.0.1:" + pagePort
	}
	if r.Host != host {
		http.Error(w, "open http://"+host+"/", http.StatusMisdirectedRequest)
		return
	}
	if r.Method == http.MethodGet && r.URL.Path == "/" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(pageHTML)
		return
	}
	// A page of another site can send this header only after asking, and nothing here says yes.
	// The browser also says itself which page is asking.
	origin, site := r.Header.Get("Origin"), r.Header.Get("Sec-Fetch-Site")
	if r.Header.Get("X-NeroNet-Sign") == "" || (origin != "" && origin != "http://"+host) || (site != "" && site != "same-origin") {
		http.NotFound(w, r)
		return
	}
	s.mu.Lock()
	s.quiet = 0
	s.mu.Unlock()
	said, err := s.answer(r)
	status := http.StatusOK
	if err != nil {
		var p *pageProblem
		if !errors.As(err, &p) {
			log.Print(err)
			p = &pageProblem{Code: "other", Detail: err.Error()}
		}
		status, said = http.StatusBadRequest, p
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(said)
}

func (s *signPage) answer(r *http.Request) (any, error) {
	r.Body = http.MaxBytesReader(nil, r.Body, 8<<20)
	switch r.Method + " " + r.URL.Path {
	case "GET /api/here":
		return true, nil
	case "POST /api/close":
		if s.end != nil {
			s.end()
		}
		return true, nil
	case "GET /api/given":
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.given == nil || r.URL.Query().Get("word") != s.word {
			return nil, nil
		}
		given := s.given
		s.given = nil
		return given, nil
	case "GET /api/proof":
		if s.secret == nil {
			return nil, &pageProblem{Code: "other", Detail: r.URL.Path}
		}
		return hex.EncodeToString(proof(s.secret, s.host, r.URL.Query().Get("question"))), nil
	case "GET /api/key":
		return s.key()
	case "POST /api/key":
		var in struct {
			Passphrase string `json:"passphrase"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			return nil, err
		}
		if len(in.Passphrase) < sigbundle.MinPassphrase {
			return nil, &pageProblem{Code: "short"}
		}
		if _, _, err := makeKey(s.dir, false, s.now(), func() ([]byte, error) { return []byte(in.Passphrase), nil }); err != nil {
			return nil, err
		}
		return s.key()
	case "POST /api/public":
		var in struct {
			Passphrase string `json:"passphrase"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			return nil, err
		}
		return s.publicAgain(in.Passphrase)
	case "POST /api/copy", "POST /api/compare":
		var in struct {
			Passphrase string `json:"passphrase"`
			Copy       string `json:"copy"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			return nil, err
		}
		k, err := s.key()
		if err != nil {
			return nil, err
		}
		if k == nil {
			return nil, &pageProblem{Code: "no_key"}
		}
		if r.URL.Path == "/api/compare" {
			return map[string]bool{"same": in.Copy == string(k.file)}, nil
		}
		if _, err := k.open(in.Passphrase); err != nil {
			return nil, err
		}
		return map[string]string{"copy": string(k.file)}, nil
	case "POST /api/review":
		var in struct {
			List   deviceExport `json:"list"`
			Except []string     `json:"except"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.List.OrganizationID == "" || in.List.Devices == nil {
			return nil, &pageProblem{Code: "not_a_list"}
		}
		return s.review(in.List, in.Except)
	case "POST /api/sign":
		var in struct {
			Shown      string `json:"shown"`
			Passphrase string `json:"passphrase"`
		}
		if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
			return nil, err
		}
		return s.sign(in.Shown, in.Passphrase)
	}
	return nil, &pageProblem{Code: "other", Detail: r.URL.Path}
}

type pageKey struct {
	Name   string           `json:"name"`
	ID     string           `json:"id"`
	Path   string           `json:"path"`
	Test   bool             `json:"test"`
	Public sigbundle.Signer `json:"public"`

	file []byte // the private half, encrypted. It leaves only for whoever knows the passphrase
}

// key is the owner's key, or the test key when there is no other; null before there is one.
func (s *signPage) key() (*pageKey, error) {
	for _, test := range []bool{false, true} {
		private, public := keyNames(test)
		k := &pageKey{Path: filepath.Join(s.dir, private), Test: test}
		data, err := os.ReadFile(k.Path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		k.file = data
		half, err := os.ReadFile(filepath.Join(s.dir, public))
		if err == nil {
			err = json.Unmarshal(half, &k.Public)
		}
		if err != nil {
			return nil, &pageProblem{Code: "no_public", Detail: filepath.Join(s.dir, public)}
		}
		k.Name, k.ID = k.Public.Name, k.Public.ID()
		return k, nil
	}
	return nil, nil
}

// publicAgain writes the public half once more, from the key itself: the power can go between the two when the key is made.
func (s *signPage) publicAgain(pass string) (*pageKey, error) {
	for _, test := range []bool{false, true} {
		private, public := keyNames(test)
		data, err := os.ReadFile(filepath.Join(s.dir, private))
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		_, signer, err := sigbundle.Decrypt(data, []byte(pass))
		if err != nil {
			return nil, &pageProblem{Code: "passphrase"}
		}
		half, err := json.MarshalIndent(signer, "", "  ")
		if err != nil {
			return nil, err
		}
		if err := durable.Write(filepath.Join(s.dir, public), half, 0o644); err != nil {
			return nil, err
		}
		return s.key()
	}
	return nil, &pageProblem{Code: "no_key"}
}

func (k *pageKey) open(pass string) (*sigbundle.PrivateKey, error) {
	key, signer, err := sigbundle.Decrypt(k.file, []byte(pass))
	if err != nil {
		return nil, &pageProblem{Code: "passphrase"}
	}
	if signer.ID() != k.ID {
		return nil, &pageProblem{Code: "no_public", Detail: strings.TrimSuffix(k.Path, ".key") + "-public.json"}
	}
	return key, nil
}

type pageDevice struct {
	membership.Device
	Fingerprint string `json:"fingerprint"`
}

func shownDevice(d membership.Device) *pageDevice {
	out := &pageDevice{Device: d}
	var key [32]byte
	if n, err := hex.Decode(key[:], []byte(d.PublicKeyHex)); err == nil && n == len(key) {
		out.Fingerprint = control.KeyFingerprint(key)
	}
	return out
}

type pageChange struct {
	Kind    string      `json:"kind"`
	Device  *pageDevice `json:"device"`
	Was     *pageDevice `json:"was,omitempty"`
	Differs []string    `json:"differs,omitempty"`
}

type pageReview struct {
	Shown        string        `json:"shown"`
	Organization string        `json:"organization"`
	Devices      int           `json:"devices"`
	Changes      []pageChange  `json:"changes"`
	Held         []*pageDevice `json:"held"`
	Notes        []note        `json:"notes"`
}

func (s *signPage) review(export deviceExport, except []string) (*pageReview, error) {
	k, err := s.key()
	if err != nil {
		return nil, err
	}
	if k == nil {
		return nil, &pageProblem{Code: "no_key"}
	}
	p, err := propose(export, k.Public, membersOptions{kept: k.Path, except: except, now: s.now()})
	if err != nil {
		return nil, &pageProblem{Code: "bad_list", Detail: err.Error()}
	}
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.shown, s.shownID = p, base64.RawURLEncoding.EncodeToString(raw)
	out := &pageReview{Shown: s.shownID, Organization: p.list.Organization, Devices: len(p.list.Devices), Changes: []pageChange{}, Held: []*pageDevice{}, Notes: p.notes}
	for _, c := range p.changes {
		change := pageChange{Kind: c.Kind, Device: shownDevice(c.Device), Differs: c.Differs}
		if c.Kind == "changed" {
			change.Was = shownDevice(c.Was)
		}
		out.Changes = append(out.Changes, change)
	}
	for _, d := range p.held {
		out.Held = append(out.Held, shownDevice(d))
	}
	return out, nil
}

// sign signs what the page showed last, and nothing else.
func (s *signPage) sign(shown, pass string) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shown == nil || shown != s.shownID {
		return nil, &pageProblem{Code: "shown_again"}
	}
	k, err := s.key()
	if err != nil {
		return nil, err
	}
	if k == nil {
		return nil, &pageProblem{Code: "no_key"}
	}
	key, err := k.open(pass)
	if err != nil {
		return nil, err
	}
	data, notKept := s.shown.sign(key)
	if data == nil {
		return nil, notKept
	}
	s.shown = nil
	return map[string]any{"bundle": string(data), "kept": notKept == nil}, nil
}
