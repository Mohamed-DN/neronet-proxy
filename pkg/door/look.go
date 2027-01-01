package door

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"
)

// What became of a page.
const (
	// Answers is a program that answered with the key it should have.
	Answers = "answers"
	// NoAnswer is a program that is off, or that does not speak the scheme it is listed with.
	NoAnswer = "no_answer"
	// OtherKey is a program with a key that nobody accepted yet: the page stays closed.
	OtherKey = "other_key"
	// Refused is a page the door may not serve (Service.Check).
	Refused = "refused"
	// NoCertificate is a certificate that does not hold for the name of the page, or no longer.
	NoCertificate = "no_certificate"
)

// lookEvery is how often the door asks the programs whether they are there, and looksAtOnce how many together.
const (
	lookEvery   = time.Minute
	looksAtOnce = 8
)

// State is what the door says of one page.
type State struct {
	ID    string `json:"id"`
	State string `json:"state"`
	// Key is the one the program shows, with OtherKey.
	Key string `json:"key,omitempty"`
}

// Watch asks the programs again and again how they are, until ctx ends.
func (d *Door) Watch(ctx context.Context) {
	tick := time.NewTicker(lookEvery)
	defer tick.Stop()
	for {
		d.look(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-d.changed:
		}
	}
}

func (d *Door) look(ctx context.Context) {
	pages, refused := *d.pages.Load(), *d.refused.Load()
	states := make([]State, 0, len(pages)+len(refused))
	for _, id := range refused {
		states = append(states, State{ID: id, State: Refused})
	}
	var mu sync.Mutex
	var all sync.WaitGroup
	place := make(chan struct{}, looksAtOnce)
	for _, p := range pages {
		all.Go(func() {
			place <- struct{}{}
			defer func() { <-place }()
			s := d.lookAt(ctx, p)
			mu.Lock()
			defer mu.Unlock()
			states = append(states, s)
		})
	}
	all.Wait()
	if ctx.Err() == nil {
		d.states.Store(&states)
	}
}

// lookAt asks a program for its first page, as a visitor without a cookie would, and reads nothing of the answer.
func (d *Door) lookAt(ctx context.Context, p *page) State {
	ctx, stop := context.WithTimeout(ctx, 10*time.Second)
	defer stop()
	s := State{ID: p.ID}
	if certificate, err := d.certificate(); err != nil || certificate.Leaf == nil ||
		certificate.Leaf.VerifyHostname(p.Name) != nil || time.Now().After(certificate.Leaf.NotAfter) {
		s.State = NoCertificate
	}
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, p.Target.Scheme+"://"+p.Target.Address.String()+"/", nil)
	if err != nil {
		s.State = Refused
		return s
	}
	r.Host = p.Name
	r.Header.Set("X-Forwarded-Proto", "https")
	r.Header.Set("X-Forwarded-Host", p.Name)
	r.Header.Set("User-Agent", "neronet-door")
	a, err := p.proxy.Transport.RoundTrip(r)
	if err == nil {
		_ = a.Body.Close()
	}
	switch {
	case errors.Is(err, errKey):
		s.State, s.Key = OtherKey, d.keyOf(ctx, p)
	case err != nil:
		s.State = NoAnswer
	case s.State == "":
		s.State = Answers
	}
	return s
}

// keyOf reads the key a program shows, for an administrator to compare. Nothing is sent to it.
func (d *Door) keyOf(ctx context.Context, p *page) string {
	c, err := p.proxy.Transport.(*http.Transport).DialContext(ctx, "tcp", "")
	if err != nil {
		return ""
	}
	defer func() { _ = c.Close() }()
	key := ""
	_ = tls.Client(c, &tls.Config{
		MinVersion: tls.VersionTLS12, ServerName: p.Name,
		InsecureSkipVerify: true, //nolint:gosec // it is only looked at
		VerifyConnection: func(c tls.ConnectionState) error {
			if len(c.PeerCertificates) > 0 {
				key = KeyOf(c.PeerCertificates[0])
			}
			return errKey
		},
	}).HandshakeContext(ctx)
	return key
}

// tell answers a node that asked for the states, for the request for a certificate, or for the use of the links.
func (d *Door) tell(c net.Conn, asked Visit) {
	defer func() { _ = c.Close() }()
	_ = c.SetWriteDeadline(time.Now().Add(headerPatience))
	if asked.Request {
		var r *Request
		if d.request != nil {
			r = d.request()
		}
		_ = json.NewEncoder(c).Encode(r)
		return
	}
	if asked.Uses {
		_ = json.NewEncoder(c).Encode(d.uses())
		return
	}
	_ = json.NewEncoder(c).Encode(*d.states.Load())
}
