package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"runtime/debug"
	"slices"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

const (
	// endsEarly is how long before the end of its grant this program stops, so that it never goes on after the others.
	endsEarly = 30 * time.Second
	// liveFor is how long the addresses of a device are told to its peers after it last asked.
	liveFor = 5 * time.Minute
)

// server is the stand-in. Without a grant it holds its keys, the sealed boxes and what it closed, and nothing opened.
type server struct {
	certificateEnds func() time.Time // of the TLS certificate, set once at the start
	key             ed25519.PrivateKey
	home, judge     string // public keys
	store           *store
	now             func() moment
	logf            func(string, ...any)

	// putting is held while a box is written; mu is taken inside it, never the other way round.
	putting sync.Mutex

	mu          sync.Mutex
	started     moment
	memory      memory
	asked       uint64 // the list whose end the judge asked for last, until it asks for none
	heardHome   int64
	homeCounter int64
	savedAt     moment // when the counter was last written
	box         *boxNote
	run         *running // nil without a grant
}

// boxNote is what is known of the newest box while it is sealed.
type boxNote struct {
	sha256   string // of the whole box as home sent it
	number   uint64
	madeAt   int64
	survival uint64
	relay    []string
}

// running is everything that exists only while a grant runs.
type running struct {
	number   uint64
	kind     standin.Kind
	grant    *standin.Envelope
	notAfter int64
	arrived  moment
	lasts    time.Duration // from arrived

	shareNetwork, sharePeople string
	opened                    uint64 // the newest box when this was opened
	network                   network
	people                    *people

	closed        map[string]bool // public keys
	closedPersons map[string]bool

	live     map[string]*heard // by public key
	sessions map[[32]byte]*session
}

type heard struct {
	at                    moment
	endpoints, relayHomes []string
	pace                  bucket
}

func newServer(key ed25519.PrivateKey, home, judge string, st *store, now func() moment, logf func(string, ...any)) (*server, error) {
	s := &server{key: key, home: home, judge: judge, store: st, now: now, logf: logf, started: now()}
	var err error
	if s.memory, err = st.load(); err != nil {
		return nil, err
	}
	s.homeCounter = s.memory.Counter
	if err := errors.Join(st.clean(), st.dropBoxes(false)); err != nil {
		return nil, err
	}
	numbers, err := st.boxes()
	if err != nil {
		return nil, err
	}
	for _, n := range numbers {
		raw, err := st.readBox(n)
		if err != nil {
			return nil, err
		}
		b, err := readBox(raw, home)
		if err != nil || b.Number != n {
			logf("box %d on the disk is not in order and is left out: %v", n, err)
			continue
		}
		s.box = noteOf(b, raw)
		break
	}
	return s, nil
}

func noteOf(b *box, raw []byte) *boxNote {
	sum := sha256.Sum256(raw)
	return &boxNote{sha256: hex.EncodeToString(sum[:]), number: b.Number, madeAt: b.MadeAt, survival: b.SurvivalNumber, relay: b.RelayKeys}
}

// keep changes what must survive a power cut. Nothing of the change counts before it is on the disk. Call it with mu held.
func (s *server) keep(change func(m *memory)) error {
	m := s.memory
	m.Lists = slices.Clone(m.Lists)
	m.Used = slices.Clone(m.Used)
	change(&m)
	if err := s.store.save(m); err != nil {
		s.logf("nothing can be written, so nothing was changed: %v", err)
		return err
	}
	s.memory = m
	return nil
}

// current is what runs now, or nil. It ends what is over. Call it with mu held.
func (s *server) current() *running {
	if s.run != nil && s.now().since(s.run.arrived) >= s.run.lasts {
		s.end("the grant is over")
	}
	return s.run
}

// end forgets the grant, the halves of the keys and all that they opened. Call it with mu held.
func (s *server) end(why string) {
	if s.run == nil {
		return
	}
	s.logf("no longer standing in under number %d: %s", s.run.number, why)
	s.run = nil
	// Off the lock: it gives the opened box back to the system, and takes a moment.
	go debug.FreeOSMemory()
}

// tidy ends a grant on time also when nobody asks.
func (s *server) tidy() {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.current()
	if r == nil {
		return
	}
	now := s.now()
	for hash, one := range r.sessions {
		if now.since(one.began) >= sessionTime {
			delete(r.sessions, hash)
		}
	}
}

// standsIn reports whether a grant runs and there is something to stand in with. Call it with mu held.
func (s *server) standsIn() *running {
	if r := s.current(); r != nil && r.network != nil {
		return r
	}
	return nil
}

// word is what the judge answers to a watch.
type word struct {
	Phase        string            `json:"phase"`
	Number       uint64            `json:"number"`
	Grant        *standin.Envelope `json:"grant"`
	ShareNetwork string            `json:"share_network"`
	SharePeople  string            `json:"share_people"`
	Stop         bool              `json:"stop"`
	StopNumber   *uint64           `json:"stop_number"` // the list whose end the judge wants to hear
}

// take follows the judge's answer. It reports whether the judge should hear at once what became of it.
func (s *server) take(w word) (tellNow bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if w.Stop {
		number := w.Number
		if w.StopNumber != nil {
			number = *w.StopNumber
		}
		return s.stop(number)
	}
	s.asked = 0
	if w.Grant == nil {
		s.current()
		s.end("the judge gives no grant")
		return false
	}
	var g standin.Grant
	if err := standin.Open(s.judge, standin.TypeGrant, w.Grant, &g); err != nil {
		s.logf("a grant that the judge has not signed is left aside: %v", err)
		return false
	}
	if g.Kind == standin.KindHome {
		if g.Number > s.memory.Home {
			_ = s.keep(func(m *memory) { m.Home = g.Number })
		}
		if r := s.current(); r != nil && g.Number > r.number {
			s.end("home commands again")
		}
		return false
	}
	if err := s.begin(g, w); err != nil {
		s.logf("grant %d (%s) is left aside: %v", g.Number, g.Kind, err)
		// A new grant may not open anything, and the one that ran before it is not the judge's last word any more.
		if r := s.current(); r != nil && g.Number > r.number {
			s.end("a newer grant could not be taken")
		}
	}
	return false
}

// begin takes a grant for the network or for the people. Call it with mu held.
func (s *server) begin(g standin.Grant, w word) error {
	now, newest := s.now(), s.memory.newest()
	switch {
	case g.ServerKey != standin.PublicKey(s.key):
		return errors.New("it is for another server")
	case g.Number <= s.memory.Home:
		return fmt.Errorf("number %d belonged to home already", s.memory.Home)
	case g.Number < newest.Number, s.box != nil && g.Number < s.box.survival:
		return errors.New("a higher number was seen")
	case g.Number == newest.Number && newest.Stopped:
		return errors.New("it was stopped under this number")
	case !isHex(w.ShareNetwork, standin.ShareSize):
		return errors.New("the judge's half of the key is missing")
	}
	end := time.Unix(g.NotAfter, 0).Add(-endsEarly)
	lasts := min(end.Sub(now.wall), standin.GrantTime-endsEarly)
	if lasts <= 0 {
		return errors.New("it is over")
	}
	old := s.current()
	if old != nil && old.number == g.Number && old.kind == g.Kind && g.NotAfter <= old.notAfter &&
		old.network != nil && (g.Kind != standin.KindPeople || old.people != nil) {
		return nil // the same or an older one, and all is open
	}
	// The list of this number, and the proof for it, are on the disk before anything is done under it.
	if g.Number > newest.Number || newest.Kind != standin.KindPeople && newest.Kind != g.Kind {
		var unread []standin.Entry
		if g.Kind == standin.KindPeople {
			unread = s.unread(g.Number)
		}
		sheet := ""
		if s.box != nil && !s.oldCodes(g.Number) {
			sheet = s.box.sha256
		}
		if err := s.keep(func(m *memory) {
			m.begin(g, w.Grant, now)
			if g.Kind == standin.KindPeople {
				m.SheetBox = sheet
			}
			// Nobody under a network grant could close anything, so the list is empty here.
			l := &m.Lists[len(m.Lists)-1]
			for _, e := range unread {
				e.N = l.last() + 1
				l.Entries = append(slices.Clip(l.Entries), e)
			}
		}); err != nil {
			return errors.New("it could not be written down")
		}
	}
	r := &running{number: g.Number, kind: g.Kind, grant: w.Grant, notAfter: g.NotAfter, arrived: now, lasts: lasts, shareNetwork: w.ShareNetwork}
	if g.Kind == standin.KindPeople {
		r.sharePeople = w.SharePeople
	}
	r.live, r.sessions = map[string]*heard{}, map[[32]byte]*session{}
	if old != nil && old.number == g.Number {
		r.live = old.live
		if old.shareNetwork == r.shareNetwork {
			r.opened, r.network = old.opened, old.network
		}
		if old.sharePeople == r.sharePeople {
			r.people, r.sessions = old.people, old.sessions
		}
	} else {
		s.logf("standing in under number %d", g.Number)
	}
	if old == nil || old.kind != g.Kind {
		s.logf("the grant is for: %s", g.Kind)
	}
	s.run = r
	s.open()
	return nil
}

// begin starts the list of a number, or gives it the proof of the wider kind.
func (m *memory) begin(g standin.Grant, proof *standin.Envelope, now moment) {
	if m.newest().Number != g.Number {
		m.Lists = slices.DeleteFunc(m.Lists, func(l closings) bool {
			return len(l.Entries) == 0 || now.unix()-l.Entries[len(l.Entries)-1].At > int64(listsKept/time.Second)
		})
		m.Lists = append(m.Lists, closings{Number: g.Number, Began: now.unix()})
	}
	l := &m.Lists[len(m.Lists)-1]
	l.Kind, l.Grant = g.Kind, proof
	if g.Kind == standin.KindPeople && m.People != g.Number {
		m.PeopleBefore, m.People = m.People, g.Number
	}
}

// open opens the newest box as far as the grant reaches, when that is not done yet. Call it with mu held and a grant.
func (s *server) open() {
	r := s.run
	defer s.countClosed()
	if s.box == nil {
		return
	}
	if r.opened != s.box.number {
		r.network, r.people = nil, nil
	}
	if r.network == nil {
		s.openNetwork()
	}
	if r.people == nil && r.sharePeople != "" && r.network != nil {
		if err := s.openPeople(); err != nil {
			s.logf("the people box %d does not open: %v", s.box.number, err)
		}
	}
}

// openNetwork opens the newest box. Home changes the halves of the keys in two steps, here and at the judge: when it went
// dark between them, only the box before opens. Then nobody counts who is missing in the newest one.
func (s *server) openNetwork() {
	defer func() { go debug.FreeOSMemory() }() // what it takes to open a box is several times what is kept
	numbers, err := s.store.boxes()
	if err != nil {
		s.logf("the boxes cannot be read: %v", err)
		return
	}
	for _, n := range numbers {
		if n > s.box.number {
			continue
		}
		var only map[string]bool
		if n != s.box.number {
			only = setOf(s.box.relay)
		}
		opened, err := s.openPart(n, only)
		if err != nil {
			s.logf("the network box %d does not open: %v", n, err)
			continue
		}
		s.run.network, s.run.opened = opened, s.box.number
		for key := range s.run.live {
			if !slices.ContainsFunc(values(opened), func(d *device) bool { return d.key == key }) {
				delete(s.run.live, key)
			}
		}
		s.logf("the network box %d is open: %d device(s)", n, len(opened))
		return
	}
}

func values(n network) []*device {
	all := make([]*device, 0, len(n))
	for _, d := range n {
		all = append(all, d)
	}
	return all
}

func (s *server) openPart(number uint64, only map[string]bool) (network, error) {
	b, err := s.sealed(number)
	if err != nil {
		return nil, err
	}
	var plain standin.NetworkBox
	if err := standin.OpenPart(standin.KindNetwork, number, s.run.shareNetwork, b.ShareNetwork, b.Network, &plain); err != nil {
		return nil, err
	}
	return readNetwork(&plain, s.home, only)
}

func (s *server) openPeople() error {
	b, err := s.sealed(s.box.number)
	if err != nil {
		return err
	}
	var plain standin.PeopleBox
	if err := standin.OpenPart(standin.KindPeople, b.Number, s.run.sharePeople, b.SharePeople, b.People, &plain); err != nil {
		return err
	}
	p, err := readPeople(&plain)
	if err != nil {
		return err
	}
	s.run.people = p
	s.logf("the people box %d is open", b.Number)
	return nil
}

func (s *server) sealed(number uint64) (*box, error) {
	raw, err := s.store.readBox(number)
	if err != nil {
		return nil, err
	}
	b, err := readBox(raw, s.home)
	if err == nil && b.Number != number {
		err = errors.New("another number is in it")
	}
	return b, err
}

// unread is what was closed under earlier numbers and is not in the newest box yet: home has not commanded since. It stays
// closed, and with a grant for the people it goes into the new list, for the devices that were off when it was closed. Call
// it with mu held.
func (s *server) unread(number uint64) (all []standin.Entry) {
	seen := map[string]bool{}
	for _, l := range s.memory.Lists {
		for _, e := range l.Entries {
			if l.Number >= number || s.box != nil && s.box.survival > l.Number && s.box.madeAt > e.At || seen[e.Kind+e.ID] {
				continue
			}
			seen[e.Kind+e.ID] = true
			all = append(all, e)
		}
	}
	return all
}

// countClosed works out who is closed. Call it with mu held and a grant.
func (s *server) countClosed() {
	r := s.run
	r.closed, r.closedPersons = map[string]bool{}, map[string]bool{}
	for _, e := range append(s.unread(r.number), s.memory.newest().Entries...) {
		for _, key := range e.Devices {
			r.closed[key] = true
		}
		if e.Kind == standin.EntryPerson {
			r.closedPersons[e.ID] = true
		}
	}
	if r.people != nil {
		for person := range r.closedPersons {
			for _, key := range r.people.keysOf(person) {
				r.closed[key] = true
			}
		}
	}
	for key := range r.closed {
		delete(r.live, key)
	}
	for hash, one := range r.sessions {
		if r.closedPersons[one.person] || r.people != nil && r.people.names[one.person] == "" {
			delete(r.sessions, hash)
		}
	}
}

// stop ends the standing in under this number for good: first it serves nobody, then the end is written down, and only
// then the judge is told. Call it with mu held.
func (s *server) stop(number uint64) (tellNow bool) {
	if number == 0 {
		return false
	}
	if r := s.current(); r != nil && number < r.number {
		s.logf("asked to stop under number %d, which is over", number)
		return false
	}
	s.end("the judge says stop")
	tellNow = s.asked != number
	if s.over(number) {
		// Its list is what it is: empty if there is none.
		s.asked = number
		return tellNow
	}
	err := s.keep(func(m *memory) {
		if m.newest().Number != number {
			m.begin(standin.Grant{Number: number}, nil, s.now())
		}
		m.Lists[len(m.Lists)-1].Stopped = true
	})
	if err != nil {
		return false
	}
	s.asked = number
	return tellNow
}

// report is what the stand-in tells the judge each minute.
type report struct {
	From        string  `json:"from"`
	Counter     int64   `json:"counter"`
	Event       string  `json:"event"`
	HeardHomeAt int64   `json:"heard_home_at"`
	BoxNumber   uint64  `json:"box_number"`
	BoxAt       int64   `json:"box_at"`
	Ready       bool    `json:"ready"`
	Last        uint64  `json:"last"`
	Stopped     *uint64 `json:"stopped"`
}

func (s *server) report(counter int64) report {
	s.mu.Lock()
	defer s.mu.Unlock()
	newest := s.memory.newest()
	// One that has just started cannot say that home was silent before.
	r := report{From: "standin", Event: "watch", Counter: counter, HeardHomeAt: max(s.heardHome, s.started.unix()), Last: newest.last()}
	if s.box != nil {
		r.BoxNumber, r.BoxAt, r.Ready = s.box.number, s.box.madeAt, true
	}
	if run := s.current(); run != nil && run.network == nil {
		r.Ready = false
	}
	switch {
	case s.asked != 0:
		asked := s.asked
		r.Stopped, r.Last = &asked, s.memory.of(asked).last()
	case newest.Stopped:
		r.Stopped = &newest.Number
	}
	return r
}

func (s *server) lastCounter() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.homeCounter
}

// over is whether nothing can begin or go on under this number. Call it with mu held.
func (s *server) over(number uint64) bool {
	newest := s.memory.newest()
	return number < newest.Number || number <= s.memory.Home || newest.Number == number && newest.Stopped
}

// homeIsThere is called for everything that home signed, before it gets an answer: from now on home may have forgotten the codes
// that could be used in a survival. When that cannot be written down, home gets no answer.
func (s *server) homeIsThere() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.memory.SheetBox == "" {
		return nil
	}
	return s.keep(func(m *memory) { m.SheetBox = "" })
}

// homeSpoke counts a signed request of home. A counter that does not rise is a request that was seen before.
func (s *server) homeSpoke(counter int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if counter <= s.homeCounter {
		return false
	}
	s.homeCounter = counter
	now := s.now()
	s.heardHome = now.unix()
	// Written once an hour, so that a request older than that does not count after a restart either.
	if s.savedAt.wall.IsZero() || now.since(s.savedAt) >= time.Hour {
		if s.keep(func(m *memory) { m.Counter = counter }) == nil {
			s.savedAt = now
		}
	}
	return true
}

var (
	errOldBox = errors.New("a box with this number or a higher one is here")
	errDisk   = errors.New("the box could not be written")
)

// putBox keeps a box of home. Once it returns nil the box is on the disk.
func (s *server) putBox(raw []byte) (number uint64, err error) {
	b, err := readBox(raw, s.home)
	if err != nil {
		return 0, err
	}
	if err := s.homeIsThere(); err != nil {
		return 0, errDisk
	}
	s.putting.Lock()
	defer s.putting.Unlock()
	numbers, err := s.store.boxes()
	if err != nil {
		return 0, errDisk
	}
	if len(numbers) > 0 && b.Number <= numbers[0] {
		// Home sends the same one again when it did not hear the answer.
		if same, err := s.store.readBox(b.Number); b.Number < numbers[0] || err != nil || !bytes.Equal(same, raw) {
			return numbers[0], errOldBox
		}
	}
	if err := s.store.putBox(b.Number, raw, b.Erase); err != nil {
		s.logf("box %d could not be written: %v", b.Number, err)
		return 0, errDisk
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.heardHome = s.now().unix()
	if s.box == nil || s.box.number != b.Number {
		s.box = noteOf(b, raw)
		if s.current() != nil {
			s.open()
		}
	}
	return b.Number, nil
}
