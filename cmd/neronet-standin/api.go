package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/netip"
	"regexp"
	"runtime/debug"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

const (
	smallBody = 16 << 10
	// A box of 200 devices, all peers of each other with a rule both ways, is 35 MiB: it is in base64 three times over.
	largestBox  = 48 << 20
	ordinaryBox = 1 << 20

	mostEndpoints  = 16
	mostRelayHomes = 8
)

var (
	credentialPattern = regexp.MustCompile(`^nso1_[0-9a-f]{64}$`)
	relayPattern      = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
)

// api is what home and the devices speak to.
type api struct {
	*server
	requests *limiter // every one
	wrong    *limiter // those that nobody could vouch for
	codes    *limiter // attempts to sign in
	small    chan struct{}
	large    chan struct{}
}

func newAPI(s *server) *api {
	return &api{server: s,
		requests: newLimiter(allowance{300, time.Minute}, allowance{12000, time.Minute}),
		wrong:    newLimiter(allowance{100, 10 * time.Minute}, allowance{120000, 10 * time.Minute}),
		codes:    newLimiter(allowance{5, 15 * time.Minute}, allowance{300, 15 * time.Minute}),
		small:    make(chan struct{}, 4), large: make(chan struct{}, 1)}
}

func (a *api) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /v1/box", a.takeBox)
	mux.HandleFunc("POST /v1/list", a.giveList)
	mux.HandleFunc("POST /v1/beat", a.beat)
	mux.Handle("/", a.pages())
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.requests.take(from(r), a.now().steady) {
			tooMany(w)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func from(r *http.Request) netip.Prefix { return source(addr(r.RemoteAddr)) }

type addr string

func (addr) Network() string  { return "tcp" }
func (a addr) String() string { return string(a) }

func tooMany(w http.ResponseWriter) {
	w.Header().Set("Retry-After", "60")
	w.WriteHeader(http.StatusTooManyRequests)
}

func answer(w http.ResponseWriter, status int, body any) {
	raw, err := json.Marshal(body)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func fail(w http.ResponseWriter, status int, what string) {
	answer(w, status, map[string]string{"error": what})
}

// takeBox is PUT /v1/box. The signature is over all of it, so all of it has to be read first: a large one alone, a few
// small ones at a time.
func (a *api) takeBox(w http.ResponseWriter, r *http.Request) {
	if !a.wrong.take(from(r), a.now().steady) {
		tooMany(w)
		return
	}
	if r.ContentLength <= 0 || r.ContentLength > largestBox {
		fail(w, http.StatusRequestEntityTooLarge, "size")
		return
	}
	room, patience := a.small, 20*time.Second
	if r.ContentLength > ordinaryBox {
		room, patience = a.large, 3*time.Minute
	}
	select {
	case room <- struct{}{}:
		defer func() { <-room }()
	default:
		w.Header().Set("Retry-After", "20")
		fail(w, http.StatusServiceUnavailable, "busy")
		return
	}
	control := http.NewResponseController(w)
	_ = control.SetReadDeadline(time.Now().Add(patience))
	_ = control.SetWriteDeadline(time.Now().Add(patience + time.Minute))
	raw := make([]byte, 0, min(r.ContentLength, ordinaryBox))
	raw, err := readInto(raw, r.Body, r.ContentLength)
	if err != nil {
		fail(w, http.StatusBadRequest, "body")
		return
	}
	number, err := a.putBox(raw)
	if raw = nil; r.ContentLength > ordinaryBox {
		debug.FreeOSMemory()
	}
	switch {
	case err == nil:
		a.wrong.giveBack(from(r))
		answer(w, http.StatusOK, map[string]uint64{"number": number})
	case errors.Is(err, errOldBox):
		a.wrong.giveBack(from(r))
		answer(w, http.StatusConflict, map[string]any{"error": "number", "number": number})
	case errors.Is(err, errDisk):
		a.wrong.giveBack(from(r))
		fail(w, http.StatusInsufficientStorage, "disk")
	case errors.Is(err, standin.ErrSignature):
		fail(w, http.StatusUnauthorized, "signature")
	default:
		fail(w, http.StatusBadRequest, "box")
	}
}

// readInto grows with what really comes, not with what was announced.
func readInto(raw []byte, body io.Reader, length int64) ([]byte, error) {
	limited := io.LimitReader(body, length)
	for {
		if len(raw) == cap(raw) {
			raw = append(raw, 0)[:len(raw)]
		}
		n, err := limited.Read(raw[len(raw):cap(raw)])
		raw = raw[:len(raw)+n]
		if errors.Is(err, io.EOF) {
			if int64(len(raw)) != length {
				return nil, io.ErrUnexpectedEOF
			}
			return raw, nil
		}
		if err != nil {
			return nil, err
		}
	}
}

func readJSON(w http.ResponseWriter, r *http.Request, into any) error {
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, smallBody)).Decode(into)
}

type homeRequest struct {
	Counter int64  `json:"counter"`
	Want    string `json:"want"`
	// Number, when set, asks for the list of an earlier survival.
	Number uint64 `json:"number"`
}

func (h *homeRequest) Check() error {
	if h.Counter <= 0 {
		return errors.New("no counter")
	}
	return nil
}

type listAnswer struct {
	StandingIn bool              `json:"standing_in"`
	Number     uint64            `json:"number"`
	List       *standin.Envelope `json:"list"`
	Stopped    bool              `json:"stopped"`
	Grant      *standin.Envelope `json:"grant"`
	// Numbers are those of all lists that are here.
	Numbers []uint64 `json:"numbers"`
	// CertificateEnds lets home say in time that the TLS certificate here is not renewed.
	CertificateEnds int64 `json:"certificate_ends,omitempty"`
}

// giveList is POST /v1/list.
func (a *api) giveList(w http.ResponseWriter, r *http.Request) {
	if !a.wrong.take(from(r), a.now().steady) {
		tooMany(w)
		return
	}
	var e standin.Envelope
	var q homeRequest
	if err := readJSON(w, r, &e); err != nil {
		fail(w, http.StatusBadRequest, "body")
		return
	}
	if err := standin.Open(a.home, standin.TypeStandInRequest, &e, &q); err != nil {
		fail(w, http.StatusUnauthorized, "signature")
		return
	}
	if a.homeIsThere() != nil {
		fail(w, http.StatusInsufficientStorage, "disk")
		return
	}
	if !a.homeSpoke(q.Counter) {
		// Home signed it, so it may hear how far it had counted: its clock went back, or its database did.
		answer(w, http.StatusConflict, map[string]any{"error": "counter", "counter": a.lastCounter()})
		return
	}
	a.wrong.giveBack(from(r))
	if q.Want != "list" {
		fail(w, http.StatusBadRequest, "want")
		return
	}
	out, err := a.list(q.Number)
	if err != nil {
		fail(w, http.StatusInternalServerError, "list")
		return
	}
	if a.certificateEnds != nil {
		if at := a.certificateEnds(); !at.IsZero() {
			out.CertificateEnds = at.Unix()
		}
	}
	answer(w, http.StatusOK, out)
}

// list is the list of one number, or of the last survival.
func (s *server) list(number uint64) (out listAnswer, err error) {
	s.mu.Lock()
	r := s.standsIn()
	var l closings
	if number == 0 {
		l = s.memory.newest()
	}
	out.Numbers = []uint64{}
	for _, one := range s.memory.Lists {
		out.Numbers = append(out.Numbers, one.Number)
		if one.Number == number {
			l = one
		}
	}
	if number != 0 && l.Number == 0 && s.over(number) {
		// Nothing was closed under it, and home may need to hear just that.
		l = closings{Number: number, Stopped: true}
	}
	out.StandingIn, out.Number, out.Stopped, out.Grant = r != nil, l.Number, l.Stopped, l.Grant
	if r != nil && r.number == l.Number && (r.kind == standin.KindPeople || l.Kind != standin.KindPeople) {
		out.Grant = r.grant
	}
	s.mu.Unlock()
	if l.Number > 0 {
		out.List, err = standin.Sign(s.key, standin.TypeList, l.list())
	}
	return out, err
}

// beat is POST /v1/beat.
func (a *api) beat(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	runs := a.standsIn() != nil
	a.mu.Unlock()
	if !runs {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if !a.wrong.take(from(r), a.now().steady) {
		tooMany(w)
		return
	}
	credential, isBearer := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	var q standin.BeatRequest
	if !isBearer || !credentialPattern.MatchString(credential) {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if err := readJSON(w, r, &q); err != nil || q.Check() != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	beat, list, status := a.beatFor(&q, sha256.Sum256([]byte(credential)))
	if status != http.StatusUnauthorized {
		a.wrong.giveBack(from(r))
	}
	if status != http.StatusOK {
		w.WriteHeader(status)
		return
	}
	var err error
	if beat.List, err = standin.Sign(a.key, standin.TypeList, list); err == nil {
		var signed *standin.Envelope
		if signed, err = standin.Sign(a.key, standin.TypeBeat, beat); err == nil {
			answer(w, http.StatusOK, signed)
			return
		}
	}
	w.WriteHeader(http.StatusInternalServerError)
}

// beatFor notes where a device is and gathers what it is told.
func (s *server) beatFor(q *standin.BeatRequest, credential [32]byte) (*standin.Beat, *standin.List, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.standsIn()
	if r == nil {
		return nil, nil, http.StatusServiceUnavailable
	}
	d := r.network[q.NodeID]
	var wanted [32]byte
	if d != nil {
		wanted = d.credential
	}
	if subtle.ConstantTimeCompare(wanted[:], credential[:]) != 1 || d == nil || r.closed[d.key] {
		return nil, nil, http.StatusUnauthorized
	}
	now := s.now()
	h := r.live[d.key]
	if h == nil {
		h = &heard{pace: bucket{level: 6, at: now.steady}}
		r.live[d.key] = h
	}
	if !h.pace.take(allowance{6, time.Minute}, now.steady) {
		return nil, nil, http.StatusTooManyRequests
	}
	h.at, h.endpoints, h.relayHomes = now, endpointsIn(q.Endpoints), relaysIn(q.RelayHomes)

	beat := &standin.Beat{Nonce: q.Nonce, NodeID: d.id, At: now.unix(), Grant: r.grant, State: d.state, Live: []standin.Live{}}
	for key := range d.peers {
		if p := r.live[key]; p != nil && !r.closed[key] && now.since(p.at) < liveFor {
			beat.Live = append(beat.Live, standin.Live{PublicKey: key, Endpoints: p.endpoints, RelayHomes: p.relayHomes})
		}
	}
	return beat, s.memory.newest().list().For(func(key string) bool { return d.knows[key] }), http.StatusOK
}

// endpointsIn keeps what is an address and a port that somebody else can reach.
func endpointsIn(list []string) []string {
	out := []string{}
	for _, one := range list {
		ap, err := netip.ParseAddrPort(one)
		if ip := ap.Addr().Unmap(); err != nil || ap.Port() == 0 || ip.Zone() != "" || ip.IsLoopback() || ip.IsUnspecified() || ip.IsMulticast() ||
			ip.IsLinkLocalUnicast() || len(out) == mostEndpoints {
			continue
		}
		out = append(out, netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port()).String())
	}
	return out
}

func relaysIn(list []string) []string {
	out := []string{}
	for _, one := range list {
		if relayPattern.MatchString(one) && len(out) < mostRelayHomes {
			out = append(out, one)
		}
	}
	return out
}

// relayKeys is what the relay on this computer reads (derpwire.StandInKeys).
type relayKeys struct {
	Keys     []string `json:"keys"`
	Closed   []string `json:"closed"`
	NotAfter int64    `json:"not_after"`
}

// relayHandler serves GET /v1/relay-keys, on a listener that only this computer reaches.
func (s *server) relayHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/relay-keys", func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		run := s.standsIn()
		if run == nil {
			s.mu.Unlock()
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		out := relayKeys{Keys: []string{}, Closed: []string{}, NotAfter: s.now().wall.Add(run.lasts - s.now().since(run.arrived)).Unix()}
		for _, key := range s.box.relay {
			if !run.closed[key] {
				out.Keys = append(out.Keys, key)
			}
		}
		for key := range run.closed {
			out.Closed = append(out.Closed, key)
		}
		s.mu.Unlock()
		answer(w, http.StatusOK, out)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !from(r).Addr().IsLoopback() {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
