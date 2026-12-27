package door

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Links (ADR 0092) let somebody who installs nothing open one page from the internet. Their connections come through an
// entrance, which passes bytes on and cannot read them; the node says so in the Visit. Nothing of a page is for them
// without a link, whoever may open it otherwise.

// Link is what the node writes of one, in LinksFile.
type Link struct {
	ID string `json:"id"`
	// Service and Name are those of the page. A link that does not fit its page opens nothing.
	Service string `json:"service"`
	Name    string `json:"name"`
	// SecretSHA256 is the hash of the 32 bytes that the address of the link ends with. Nobody but its owner has those.
	SecretSHA256 string    `json:"secret_sha256"`
	EndsAt       time.Time `json:"ends_at"`
}

// LinksFile is a list of Link, beside the list of pages. It is a file of its own because the door closes the visitors of a
// page that changes, and a link is no change of its page.
const LinksFile = "links.json"

// LinkUse is when a link was last used.
type LinkUse struct {
	ID string    `json:"id"`
	At time.Time `json:"at"`
}

const (
	// ownPaths belong to the door at every page for who comes from outside. No program ever hears of them.
	ownPaths = "/.neronet"
	linkPath = ownPaths + "/link"
	// linkCookie: a browser takes a name that begins like this only over https, for this very name and without a Domain, so
	// no neighbour can set it.
	linkCookie = "__Host-neronet-link"
	// outsider is the address a program is told for them: one that belongs to nobody (RFC 5737), and not one of the home,
	// to which many programs give more.
	outsider = "192.0.2.1"

	maxBrowsers = 3
	// maxOutside are the connections of entrances, counted apart from those of the devices.
	maxOutside = 1024
	// maxStrangers are those among them who have shown no link. One more takes the place of who came first: many strangers
	// at once then never keep out somebody who has a link and needs a moment to show it.
	maxStrangers  = 512
	maxWrong      = 5
	secretLen     = 32
	secretText    = 43 // as the link has it
	openPatience  = 10 * time.Second
	strangersSaid = time.Minute
	strangerStays = 30 * time.Second
	// sessionsFile is beside the key of the certificate.
	sessionsFile = "link-sessions.json"
)

var linkID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (l *Link) check() error {
	if !linkID.MatchString(l.ID) || l.Service == "" || !nameShape.MatchString(l.Name) || !IsKey(l.SecretSHA256) || l.EndsAt.IsZero() {
		return fmt.Errorf("link %q is none", l.ID)
	}
	return nil
}

func (l *Link) runs(now time.Time) bool { return now.Before(l.EndsAt) }

// SetLinks replaces the links. What was opened with one that changed, went or ended is closed; nobody else notices.
func (d *Door) SetLinks(links []Link) error {
	next := make(map[string]Link, len(links))
	var refused []error
	for _, l := range links {
		if err := l.check(); err != nil {
			refused = append(refused, err)
			continue
		}
		next[l.ID] = l
	}
	d.mu.Lock()
	d.links = next
	for id := range d.used {
		if _, ok := next[id]; !ok {
			delete(d.used, id)
		}
	}
	d.mu.Unlock()
	d.endLinks()
	return errors.Join(refused...)
}

// endLinks closes what was opened with a link that is no more, and who has come from outside and shown none in a while:
// they would take the places of those who have one.
func (d *Door) endLinks() {
	now := time.Now()
	var out []*visitor
	d.mu.Lock()
	for v := range d.here {
		if v.visit.Entrance && len(v.links) == 0 && now.Sub(v.came) > strangerStays {
			out = append(out, v)
		}
		for id, with := range v.links {
			if l, ok := d.links[id]; !ok || !l.same(with) || !l.runs(now) {
				out = append(out, v)
				break
			}
		}
	}
	d.mu.Unlock()
	for _, v := range out {
		_ = v.Close()
	}
}

func (l Link) same(o Link) bool {
	return l.ID == o.ID && l.Service == o.Service && l.Name == o.Name && l.SecretSHA256 == o.SecretSHA256 && l.EndsAt.Equal(o.EndsAt)
}

// linkedLocked is whether a page has a link that runs.
func (d *Door) linkedLocked(service string) bool {
	now := time.Now()
	for _, l := range d.links {
		if l.Service == service && l.runs(now) {
			return true
		}
	}
	return false
}

func (d *Door) linked(service string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.linkedLocked(service)
}

// session is the link that a request of this visitor belongs to. The connection is noted beside it, so that it ends with it.
func (d *Door) session(v *visitor, r *http.Request) (string, bool) {
	now := time.Now()
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, c := range r.CookiesNamed(linkCookie) {
		id, _, _ := strings.Cut(c.Value, ".")
		l, ok := d.links[id]
		if !ok || l.Service != v.visit.Service || l.Name != v.page.Name || !l.runs(now) || !d.sessions.made(l, c.Value) {
			continue
		}
		d.useLocked(v, l, now)
		return id, true
	}
	return "", false
}

func (d *Door) useLocked(v *visitor, l Link, now time.Time) {
	if v.links == nil {
		v.links = map[string]Link{}
	}
	v.links[l.ID], d.used[l.ID] = l, now
}

// uses is when each link was last used since the door runs.
func (d *Door) uses() []LinkUse {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]LinkUse, 0, len(d.used))
	for id, at := range d.used {
		out = append(out, LinkUse{ID: id, At: at.UTC()})
	}
	return out
}

// find is the link of this page that a secret opens. Every link of the page is compared, whichever fits.
func (d *Door) find(v *visitor, secret []byte) (Link, bool) {
	sum, now := sha256.Sum256(secret), time.Now()
	d.mu.Lock()
	defer d.mu.Unlock()
	var found Link
	fits := false
	for _, l := range d.links {
		if l.Service != v.visit.Service || l.Name != v.page.Name || !l.runs(now) {
			continue
		}
		if want, _ := hex.DecodeString(l.SecretSHA256); subtle.ConstantTimeCompare(want, sum[:]) == 1 {
			found, fits = l, true
		}
	}
	return found, fits
}

// openLink is what the page of the door sends the secret to.
func (d *Door) openLink(w http.ResponseWriter, r *http.Request, v *visitor) int {
	if !v.page.sameOrigin(r) {
		return http.StatusForbidden
	}
	// Refused before anything is waited for.
	if r.ContentLength < 0 || r.ContentLength > secretText {
		return http.StatusForbidden
	}
	if !v.opening.CompareAndSwap(false, true) {
		return http.StatusTooManyRequests
	}
	defer v.opening.Store(false)
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(openPatience))
	text, err := io.ReadAll(io.LimitReader(r.Body, secretText))
	if err != nil {
		return http.StatusBadRequest
	}
	if !v.visit.Entrance {
		return http.StatusNoContent // a device of the network needs no link
	}
	secret, err := base64.RawURLEncoding.Strict().DecodeString(string(text))
	l, ok := Link{}, false
	if err == nil && len(secret) == secretLen {
		l, ok = d.find(v, secret)
	}
	if !ok {
		// Nobody guesses 32 bytes, so this only keeps the work small. It is counted for the connection: counted for the page,
		// it would let anybody shut out those who have the link.
		if v.wrong.Add(1) >= maxWrong {
			w.Header().Set("Connection", "close")
		}
		return http.StatusForbidden
	}
	if id, has := d.session(v, r); has && id == l.ID {
		return http.StatusNoContent
	}
	value, err := d.sessions.start(l)
	if errors.Is(err, errBrowsers) {
		return http.StatusConflict
	}
	if err != nil {
		d.logf("link %s was not opened: %v", l.ID, err)
		return http.StatusServiceUnavailable
	}
	d.mu.Lock()
	d.used[l.ID] = time.Now()
	d.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: linkCookie, Value: value, Path: "/", Expires: l.EndsAt, MaxAge: max(1, int(time.Until(l.EndsAt).Seconds())),
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
	return http.StatusNoContent
}

// serveOwn answers at the paths of the door.
func (d *Door) serveOwn(w http.ResponseWriter, r *http.Request, v *visitor) {
	switch {
	case r.URL.Path != linkPath:
		say(w, r, http.StatusNotFound, saysNoLink)
	case r.Method == http.MethodGet || r.Method == http.MethodHead:
		showLinkPage(w, r)
	case r.Method == http.MethodPost:
		w.Header().Set("Cache-Control", "no-store")
		status := d.openLink(w, r, v)
		if status == http.StatusNoContent {
			d.logf("service %s: a link was opened", v.visit.Service)
		} else {
			d.stranger()
		}
		w.WriteHeader(status)
	default:
		w.Header().Set("Allow", "GET, HEAD, POST")
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func isOwnPath(path string) bool { return path == ownPaths || strings.HasPrefix(path, ownPaths+"/") }

// stranger counts who came through an entrance and got nothing. One line in a while: anybody can cause it, and a line for
// each would push everything else out of the log.
func (d *Door) stranger() {
	d.mu.Lock()
	d.strangers++
	n := d.strangers
	say := time.Since(d.strangersAt) >= strangersSaid
	if say {
		d.strangers, d.strangersAt = 0, time.Now()
	}
	d.mu.Unlock()
	if say {
		d.logf("refused through the entrance since the last such line: %d", n)
	}
}

// errBrowsers is a link that was opened on as many browsers as it may be.
var errBrowsers = errors.New("the link was opened on enough browsers")

// sessions makes the values of the cookie, and counts for each link the browsers that were given one. A value says for
// which link it is and proves that this door made it; the secret of the link is not in it.
//
// The key and the numbers are in one file. If that is lost, so are both: the numbers begin again, and no browser from before
// has a session any more. So there are never more than maxBrowsers for a link, also after a restart.
type sessions struct {
	dir  string // of the door alone; empty where it has none, and then all this lasts until it ends
	logf func(string, ...any)

	mu     sync.Mutex
	key    []byte
	opened map[string]opening
	kept   bool // the file is there
}

type opening struct {
	Browsers int       `json:"browsers"`
	EndsAt   time.Time `json:"ends_at"`
}

type sessionsKept struct {
	Key    []byte             `json:"key"`
	Opened map[string]opening `json:"opened"`
}

func newSessions(dir string, logf func(string, ...any)) *sessions {
	s := &sessions{dir: dir, logf: logf, opened: map[string]opening{}}
	if dir != "" {
		raw, err := read(filepath.Join(dir, sessionsFile))
		var was sessionsKept
		if err == nil {
			if err = json.Unmarshal(raw, &was); err == nil && len(was.Key) != sha256.Size {
				err = errors.New("it has no key")
			}
		}
		if err == nil {
			s.key, s.kept = was.Key, true
			if was.Opened != nil {
				s.opened = was.Opened
			}
			return s
		}
		if !errors.Is(err, fs.ErrNotExist) {
			logf("who opened links before has to open them again, %s cannot be used: %v", sessionsFile, err)
		}
	}
	s.key = make([]byte, sha256.Size)
	_, _ = rand.Read(s.key) // it never fails
	return s
}

// proof is bound to all that a link is: one with another end or another secret is another link.
func (s *sessions) proof(l Link, nonce string) string {
	m := hmac.New(sha256.New, s.key)
	_, _ = io.WriteString(m, strings.Join([]string{"neronet-link-1", l.ID, l.Service, l.Name, strconv.FormatInt(l.EndsAt.Unix(), 10), l.SecretSHA256, nonce}, "\n"))
	return base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func (s *sessions) made(l Link, value string) bool {
	parts := strings.Split(value, ".")
	return len(parts) == 3 && parts[0] == l.ID && hmac.Equal([]byte(parts[2]), []byte(s.proof(l, parts[1])))
}

// start gives a browser its session. The number is on the disk before the browser has it.
func (s *sessions) start(l Link) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.opened[l.ID].Browsers >= maxBrowsers {
		return "", errBrowsers
	}
	next, now := map[string]opening{}, time.Now()
	for id, o := range s.opened {
		// By its end and not by the list of links: that is empty for a while when the node starts.
		if now.Before(o.EndsAt) {
			next[id] = o
		}
	}
	next[l.ID] = opening{Browsers: s.opened[l.ID].Browsers + 1, EndsAt: l.EndsAt}
	if s.dir != "" {
		raw, err := json.Marshal(sessionsKept{Key: s.key, Opened: next})
		if err == nil {
			err = keepFile(s.dir, sessionsFile, raw)
		}
		switch {
		case err == nil:
			s.kept = true
		case s.kept:
			// The file has the same key and a smaller number: after a restart there would be a browser too many.
			return "", fmt.Errorf("its browsers cannot be counted: %w", err)
		default:
			s.logf("links have to be opened again after a restart of the door, it cannot write in %s: %v", s.dir, err)
			s.dir = ""
		}
	}
	s.opened = next
	nonce := rand.Text()
	return l.ID + "." + nonce + "." + s.proof(l, nonce), nil
}

// withoutLink is a Cookie header without what the door put there. The rest stays as the browser wrote it.
func withoutLink(cookies string) string {
	if !strings.Contains(strings.ToLower(cookies), strings.ToLower(linkCookie)) {
		return cookies
	}
	var kept []string
	for part := range strings.SplitSeq(cookies, ";") {
		if !isLinkCookie(part) {
			kept = append(kept, strings.TrimSpace(part))
		}
	}
	return strings.Join(kept, "; ")
}

// isLinkCookie is whether a cookie, as either side writes it, has the name of the door's or would come back with it: one
// without a name comes back as its value alone.
func isLinkCookie(cookie string) bool {
	name, _, _ := strings.Cut(strings.TrimLeft(cookie, " \t="), "=")
	name, _, _ = strings.Cut(name, ";")
	return strings.EqualFold(strings.TrimSpace(name), linkCookie)
}
