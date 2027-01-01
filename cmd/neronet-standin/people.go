package main

import (
	"cmp"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

const (
	sessionTime = 15 * time.Minute
	codeLength  = 24
)

// session is a person who showed a code. It is in memory only, and gone with the grant.
type session struct {
	person string
	form   string // proves that a form came from a page of this session
	began  moment
}

var (
	errClosedPage = errors.New("there is no page now")
	errCode       = errors.New("the code does not count")
	errSession    = errors.New("the session is over")
	errTarget     = errors.New("no such device or person")
)

// codeHash is the SHA-256 of a code as home counts it: 24 characters, lower case, no dashes and spaces.
func codeHash(typed string) string {
	code := strings.Map(func(c rune) rune {
		if c == '-' || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == 0xa0 || c == 0x2011 || c == 0x2013 {
			return -1
		}
		return c
	}, strings.ToLower(typed))
	if len(code) != codeLength {
		return ""
	}
	sum := sha256.Sum256([]byte(code))
	return hex.EncodeToString(sum[:])
}

func random() string {
	raw := make([]byte, 32)
	_, _ = rand.Read(raw) // it never fails
	return hex.EncodeToString(raw)
}

// page is what runs when the page for people is open, or nil. Call it with mu held.
func (s *server) page() *running {
	if r := s.standsIn(); r != nil && r.kind == standin.KindPeople && r.people != nil {
		return r
	}
	return nil
}

func (s *server) pageOpen() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.page() != nil
}

// oldCodes is whether the codes in the box could already be used in an earlier survival: home forgets them all afterwards,
// and says with the number in a newer box that it did. While home has said nothing at all since then, it has forgotten none, and
// those that were not used count on. Call it with mu held.
func (s *server) oldCodes(number uint64) bool {
	if s.memory.SheetBox != "" && s.memory.SheetBox == s.box.sha256 {
		return false
	}
	before := s.memory.People
	if before == number {
		before = s.memory.PeopleBefore
	}
	return before != 0 && before >= s.box.survival
}

// signIn takes a code. That it is used is on the disk before it opens anything, so it opens once also after a power cut.
func (s *server) signIn(typed string) (token string, err error) {
	hash := codeHash(typed)
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.page()
	if r == nil {
		return "", errClosedPage
	}
	person := r.people.codes[hash]
	if hash == "" || person == "" || r.closedPersons[person] || s.memory.used(hash) || s.oldCodes(r.number) {
		return "", errCode
	}
	now := s.now()
	if err := s.keep(func(m *memory) {
		m.Used = append(m.Used, usedCode{SHA256: hash, Person: person, At: now.unix()})
	}); err != nil {
		return "", err
	}
	token = random()
	r.sessions[sha256.Sum256([]byte(token))] = &session{person: person, form: random(), began: now}
	s.logf("somebody signed in with a code")
	return token, nil
}

// session finds who shows this token. Call it with mu held.
func (s *server) session(token string) (*running, *session) {
	r := s.page()
	if r == nil {
		return nil, nil
	}
	hash := sha256.Sum256([]byte(token))
	one := r.sessions[hash]
	if one != nil && s.now().since(one.began) >= sessionTime {
		delete(r.sessions, hash)
		one = nil
	}
	return r, one
}

func (s *server) signOut(token, form string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r, one := s.session(token); one != nil && sameText(one.form, form) {
		delete(r.sessions, sha256.Sum256([]byte(token)))
	}
}

func sameText(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

// target is a device or a person as the page shows it.
type target struct {
	Kind, ID, Name, Owner string
	Closed, Self          bool
	Devices               []string // names of those that go with a person
}

type overview struct {
	Me, Form         string
	Left             time.Duration
	Age              time.Duration
	Devices, Persons []target
}

// overview is the page of one session.
func (s *server) overview(token string) (*overview, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, one := s.session(token)
	if r == nil {
		return nil, errClosedPage
	}
	if one == nil {
		return nil, errSession
	}
	now := s.now()
	o := &overview{Me: r.people.names[one.person], Form: one.form, Left: sessionTime - now.since(one.began), Age: max(0, now.wall.Sub(time.Unix(s.box.madeAt, 0)))}
	for _, d := range r.people.devices {
		o.Devices = append(o.Devices, *r.target(one, standin.EntryDevice, d.PublicKey))
	}
	for _, id := range r.people.order {
		o.Persons = append(o.Persons, *r.target(one, standin.EntryPerson, id))
	}
	slices.SortStableFunc(o.Devices, func(a, b target) int {
		return cmp.Or(cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), cmp.Compare(a.ID, b.ID))
	})
	return o, nil
}

// target finds a device by its key or a person by the id.
func (r *running) target(one *session, kind, id string) *target {
	switch kind {
	case standin.EntryDevice:
		for _, d := range r.people.devices {
			if d.PublicKey == id {
				return &target{Kind: kind, ID: id, Name: cmp.Or(d.Name, id[:16]), Owner: r.people.names[personOf(d)], Closed: r.closed[id]}
			}
		}
	case standin.EntryPerson:
		if name := r.people.names[id]; name != "" {
			t := &target{Kind: kind, ID: id, Name: name, Closed: r.closedPersons[id], Self: id == one.person}
			for _, d := range r.people.devices {
				if personOf(d) == id {
					t.Devices = append(t.Devices, cmp.Or(d.Name, d.PublicKey[:16]))
				}
			}
			return t
		}
	}
	return nil
}

// ask is what the page needs to ask before it blocks.
func (s *server) ask(token, kind, id string) (*target, string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, one := s.session(token)
	if r == nil {
		return nil, "", errClosedPage
	}
	if one == nil {
		return nil, "", errSession
	}
	t := r.target(one, kind, id)
	if t == nil || t.Self {
		return nil, "", errTarget
	}
	return t, one.form, nil
}

// block closes a device, or a person with all their devices. It counts once it is on the disk, and nothing here takes it
// back.
func (s *server) block(token, form, kind, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, one := s.session(token)
	if r == nil {
		return errClosedPage
	}
	if one == nil || !sameText(one.form, form) {
		return errSession
	}
	t := r.target(one, kind, id)
	if t == nil || t.Self {
		return errTarget
	}
	if t.Closed {
		return nil
	}
	e := standin.Entry{Kind: kind, ID: id, At: s.now().unix()}
	if kind == standin.EntryPerson {
		e.Devices = r.people.keysOf(id)
	} else {
		e.Devices = []string{id}
	}
	if err := s.keep(func(m *memory) {
		l := &m.Lists[len(m.Lists)-1]
		e.N = l.last() + 1
		l.Entries = append(slices.Clip(l.Entries), e)
	}); err != nil {
		return err
	}
	s.countClosed()
	s.logf("entry %d of list %d: a %s is closed", e.N, r.number, kind)
	return nil
}
