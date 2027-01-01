package meshnode

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// A server that stands in while the control plane is dark.
//
// The node does not believe that server. It believes the judge, that the server stands in at all and until when, and home,
// whose last word about this node the server passes on. From both together it only ever takes away: what it runs is the last
// document of home, less what is not in home's last word, less what the stand-in took away. The answer of a stand-in has no
// field for anything else.
//
// What was taken away stays on the disk after home is back, until home has read it and for as long after that as home could
// be loaded from a backup that does not know of it.

const (
	standInFileName = "standin.json"
	standInFormat   = 1

	// homeSilentFor is how long home has not answered before the node asks the stand-in, and standInEvery how often it does.
	homeSilentFor = 3 * time.Minute
	standInEvery  = time.Minute
	// standInAlone is how long after the last word of home itself a stand-in may still vouch for the document.
	standInAlone = 7 * 24 * time.Hour
	// maxNoteDays is the longest that home can have a note kept after it has read it.
	maxNoteDays = 90
	// standInSavedEvery is how often a grant that was only renewed is written down.
	standInSavedEvery = 10 * time.Minute
)

// standInNotes is what lands on the disk, beside the key. Times are Unix seconds.
type standInNotes struct {
	Format int `json:"format"`
	// HomeNumber is the highest number of a grant that says home commands. The higher one of it and Grant is the highest seen.
	HomeNumber uint64 `json:"home_number"`
	// JudgeKey is whose numbers these are.
	JudgeKey string `json:"judge_key,omitempty"`
	// Grant is the newest one of a stand-in, and EndsAt when it ends for this node.
	Grant  *standin.Grant `json:"grant,omitempty"`
	EndsAt int64          `json:"ends_at,omitempty"`
	// LatestAt is the latest time known here, from the judge or while one of its grants ran.
	LatestAt int64 `json:"latest_at"`
	// State is home's last word, as the stand-in passed it on. It holds until home speaks itself.
	State *standin.NodeState `json:"state,omitempty"`
	// VouchedAt is until when that shows home's document to be true.
	VouchedAt int64       `json:"vouched_at,omitempty"`
	Taken     []takenAway `json:"taken,omitempty"`
}

// takenAway is an entry of a stand-in's list. Number and N name it, and no stand-in uses them twice.
type takenAway struct {
	// Server is the key of that stand-in.
	Server string   `json:"server"`
	Number uint64   `json:"number"`
	N      uint64   `json:"n"`
	Keys   []string `json:"keys"`
	Person string   `json:"person,omitempty"`
	// ReadAt is when home said that it has read this, by home's clock. 0 is not yet.
	ReadAt int64 `json:"read_at,omitempty"`
}

// standInState is guarded by applyMu.
type standInState struct {
	notes standInNotes
	// unreadable: the notes on the disk could not be read. They stay as they are until home has spoken.
	unreadable bool
	// unsaved: what is on the disk is older.
	unsaved bool
	savedAt time.Time
	// told is LatestAt to the moment, at is when it was learned, and asleep how long the computer had slept by then.
	told, at time.Time
	asleep   time.Duration
	live     map[string]standin.Live
	// ran: a grant was running when this was last looked at.
	ran bool

	asking  bool
	askedAt time.Time
	// answers is how often home had answered at heardAt.
	answers uint64
	heardAt time.Time
	said    string
	// ask is control.Client.AskStandIn, but in a test, and homeAnswers control.Client.Answers.
	ask         func(context.Context, *control.StandIn, standin.BeatRequest) (*standin.Envelope, error)
	homeAnswers func() uint64
}

func standInPathFor(netmapPath string) string {
	return filepath.Join(filepath.Dir(netmapPath), standInFileName)
}

// readStandInNotes answers empty notes where there are none. Any that cannot be read are an error: something may be closed
// by them alone.
func readStandInNotes(path string) (standInNotes, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return standInNotes{}, nil
	}
	var notes standInNotes
	if err == nil {
		err = json.Unmarshal(raw, &notes)
	}
	if err == nil && notes.Format != standInFormat {
		err = fmt.Errorf("format %d is not known here", notes.Format)
	}
	if err != nil {
		return standInNotes{}, fmt.Errorf("the notes about a stand-in at %s cannot be read: %w", path, err)
	}
	return notes, nil
}

func (m *netmapManager) loadStandIn() error {
	notes, err := readStandInNotes(standInPathFor(m.path))
	s := &m.standIn
	s.notes, s.unreadable = notes, err != nil
	s.told, s.at, s.asleep = time.Unix(notes.LatestAt, 0), time.Now(), m.timeAsleep()
	s.ran = m.standInRuns()
	return err
}

// resumeStandIn is for a start with a new document from home. While a grant runs that only narrows the one before.
func (m *netmapManager) resumeStandIn(stored *persistedNetmap) error {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	if err := m.loadStandIn(); err != nil {
		return err
	}
	if stored != nil && m.standInRuns() {
		m.adopt(stored)
	}
	return nil
}

// saveStandIn writes the notes down if they changed. Callers hold applyMu.
func (m *netmapManager) saveStandIn() {
	s := &m.standIn
	if s.unreadable || !s.unsaved && reflect.DeepEqual(s.notes, standInNotes{}) {
		return
	}
	path := standInPathFor(m.path)
	if !s.unsaved {
		if onDisk, err := readStandInNotes(path); err == nil && !s.worthSaving(onDisk) {
			return
		}
	}
	s.notes.Format = standInFormat
	raw, err := json.Marshal(s.notes)
	if err == nil {
		err = writeFileWhole(path, raw)
	}
	if err != nil && !s.unsaved {
		log.Printf("[SOVEREIGN-NODE] Could not write down what a stand-in said to %s, trying again: %v", path, err)
	}
	s.unsaved = err != nil
	if err == nil {
		s.savedAt = time.Now()
	}
}

// worthSaving is false for a grant that was renewed a moment ago and nothing else.
func (s *standInState) worthSaving(onDisk standInNotes) bool {
	now := s.notes
	now.Format = onDisk.Format
	if reflect.DeepEqual(now, onDisk) {
		return false
	}
	if now.Grant == nil || onDisk.Grant == nil || s.savedAt.IsZero() || time.Since(s.savedAt) >= standInSavedEvery {
		return true
	}
	before := *onDisk.Grant
	before.IssuedAt, before.NotAfter = now.Grant.IssuedAt, now.Grant.NotAfter
	onDisk.Grant, onDisk.EndsAt, onDisk.LatestAt = &before, now.EndsAt, now.LatestAt
	return !reflect.DeepEqual(now, onDisk)
}

// standInTime is this computer's clock, or the latest time known with what has gone by since, where that is later: a clock
// that was turned back brings no grant to life again.
func (m *netmapManager) standInTime() time.Time {
	now := time.Now()
	if m.wall != nil { // a test
		now = m.wall()
	}
	s := &m.standIn
	if s.notes.LatestAt == 0 {
		return now
	}
	return latest(now, s.told.Add(time.Since(s.at)+m.timeAsleep()-s.asleep))
}

// learnTime notes a time that has come. Only one the judge vouches for may be given: a clock that was ahead once would
// otherwise end every grant to come.
func (m *netmapManager) learnTime(at time.Time) {
	s := &m.standIn
	s.notes.LatestAt, s.told, s.at, s.asleep = at.Unix(), at, time.Now(), m.timeAsleep()
}

// standInRuns says whether the judge lets somebody else command now, as far as this node knows.
func (m *netmapManager) standInRuns() bool {
	n := &m.standIn.notes
	return n.Grant != nil && n.Grant.Number > n.HomeNumber && m.standInTime().Unix() < n.EndsAt
}

// hearHome takes from a document of home what it says about the stand-in: that home commands again, and how far it has read
// the list. While a grant runs only the first counts, and by the judge known before. Callers hold applyMu, and save the notes
// once the document is in force.
func (m *netmapManager) hearHome(doc *control.NetmapResponse) {
	n := &m.standIn.notes
	n.Taken = slices.Clone(n.Taken)
	in := doc.StandIn
	if in != nil && in.JudgeKey != n.JudgeKey && !m.standInRuns() {
		n.JudgeKey, n.HomeNumber, n.Grant, n.EndsAt = in.JudgeKey, 0, nil, 0
	}
	if in != nil && in.Grant != nil {
		var grant standin.Grant
		if err := standin.Open(n.JudgeKey, standin.TypeGrant, in.Grant, &grant); err != nil || grant.Kind != standin.KindHome {
			m.sayStandIn(fmt.Sprintf("home sent a grant that is not used: %v (kind %q)", err, grant.Kind))
		} else {
			n.HomeNumber = max(n.HomeNumber, grant.Number)
		}
	}
	if !m.standInRuns() {
		// Lifting opens something, so it counts only once home commands again.
		m.settleTaken(doc)
		n.State, m.standIn.live = nil, nil
	}
}

// settleTaken drops what home has lifted, what it has read so long ago that no backup of it is older, and what only a
// stand-in knew that an administrator has replaced since. Only home's clock counts for that, not the one here.
func (m *netmapManager) settleTaken(doc *control.NetmapResponse) {
	n := &m.standIn.notes
	if len(n.Taken) == 0 {
		return
	}
	var in control.StandIn
	if doc.StandIn != nil {
		in = *doc.StandIn
	} else if over := doc.StandInOver; over != nil {
		in.Retired, in.Lifted, in.BackupDays = over.Retired, over.Lifted, over.BackupDays
	}
	var read control.StandInRead
	if in.Read != nil {
		read = *in.Read
	}
	days := maxNoteDays
	if in.BackupDays > 0 {
		days = min(days, in.BackupDays)
	}
	// Home reads the list of the stand-in it names, and one that was retired is named no more.
	retired := func(t takenAway) bool { return t.Server != in.ServerKey && slices.Contains(in.Retired, t.Server) }
	n.Taken = slices.DeleteFunc(n.Taken, func(t takenAway) bool {
		known := t.Server == in.ServerKey && (t.Number < read.Number || t.Number == read.Number && t.N <= read.UpTo)
		return (known || retired(t)) && slices.Contains(in.Lifted, control.StandInEntry{Number: t.Number, N: t.N})
	})
	for i := range n.Taken {
		t := &n.Taken[i]
		switch {
		case retired(*t):
		case t.Server == in.ServerKey && t.Number == read.Number && t.N <= read.UpTo:
			if t.ReadAt == 0 {
				t.ReadAt = doc.GeneratedAtUnix
			}
		case t.Server != in.ServerKey || read.Number <= t.Number:
			// A home that was loaded from a backup has forgotten it.
			t.ReadAt = 0
		}
	}
	n.Taken = slices.DeleteFunc(n.Taken, func(t takenAway) bool {
		if t.ReadAt == 0 {
			return retired(t)
		}
		return doc.GeneratedAtUnix-t.ReadAt >= int64(days)*24*3600
	})
	if len(n.Taken) == 0 {
		n.Taken = nil
	}
}

func (m *netmapManager) sayStandIn(what string) {
	if what != m.standIn.said {
		m.standIn.said = what
		if what != "" {
			log.Printf("[SOVEREIGN-NODE] Stand-in: %s", what)
		}
	}
}

// tendStandIn is called every few seconds. It gives the word back to home when a grant has ended, and asks the stand-in when
// that is due. Where home knows of no stand-in it does nothing.
func (m *netmapManager) tendStandIn(ctx context.Context) {
	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	m.endGrant()
	where, beat, due := m.standInDue()
	if !due {
		return
	}
	m.standIn.asking, m.standIn.askedAt = true, time.Now()
	go func() {
		err := m.askStandIn(ctx, where, beat)
		m.applyMu.Lock()
		defer m.applyMu.Unlock()
		m.standIn.asking = false
		switch {
		case ctx.Err() != nil:
		case errors.Is(err, control.ErrNotStandingIn):
			m.sayStandIn("home does not answer, and nobody stands in for it")
		case err != nil:
			m.sayStandIn(fmt.Sprintf("home does not answer, and what the stand-in says is not used: %v", err))
		}
	}()
}

// endGrant notices that the grant which ran has ended, and puts the document in force that home sent meanwhile.
func (m *netmapManager) endGrant() {
	s := &m.standIn
	runs := m.standInRuns()
	if runs {
		m.learnTime(m.standInTime())
	}
	if runs || !s.ran {
		s.ran = runs
		if s.unsaved {
			m.saveStandIn()
		}
		return
	}
	s.ran, s.live = false, nil
	if s.notes.Grant != nil {
		m.learnTime(earliest(m.standInTime(), time.Unix(s.notes.EndsAt, 0)))
	}
	m.saveStandIn()
	m.sayStandIn("its time is over, home alone counts again")
	if m.stored == nil || m.stored.Later == nil {
		return
	}
	next := m.stored.settled()
	m.hearHome(next.Netmap)
	if m.Version() == 0 || m.FailedClosed() {
		m.persist(*next)
		m.saveStandIn()
		return
	}
	if err := m.put(next.Netmap, nil, time.Unix(next.FetchedAtUnix, 0)); err != nil {
		s.ran = true // again at the next look
		log.Printf("[SOVEREIGN-NODE] Could not put the newest netmap of home in force, retrying: %v", err)
		return
	}
	m.saveStandIn()
}

// settled is the stored document once no stand-in counts: the newest of home alone.
func (p *persistedNetmap) settled() *persistedNetmap {
	next := *p
	next.Netmap, next.Later, next.FetchedAtUnix = p.Later, nil, p.ConfirmedAtUnix
	return &next
}

// standInDue says whether to ask the stand-in now, and with what.
func (m *netmapManager) standInDue() (*control.StandIn, standin.BeatRequest, bool) {
	s := &m.standIn
	none := func() (*control.StandIn, standin.BeatRequest, bool) { return nil, standin.BeatRequest{}, false }
	if m.stored == nil || m.stored.Netmap.StandIn == nil || s.asking {
		return none()
	}
	answers := s.homeAnswers
	if answers == nil {
		if m.client == nil {
			return none()
		}
		answers = m.client.Answers
	}
	now := time.Now()
	if a := answers(); a != s.answers {
		s.answers, s.heardAt = a, now
	}
	if !m.standInRuns() {
		silent := now.Sub(s.heardAt)
		if s.heardAt.IsZero() { // not once since this start
			silent = now.Sub(m.stored.toldAt(now))
		}
		if silent < homeSilentFor {
			s.said = ""
			return none()
		}
	}
	// A little less than the time, because the looks come every few seconds and not to the moment.
	if !s.askedAt.IsZero() && now.Sub(s.askedAt) < standInEvery-stalenessCheckInterval/2 {
		return none()
	}
	nonce := make([]byte, 16)
	_, _ = rand.Read(nonce)
	return m.stored.Netmap.StandIn, standin.BeatRequest{NodeID: m.standInNodeID(), Nonce: hex.EncodeToString(nonce)}, true
}

// standInNodeID is the id that home knows this node by.
func (m *netmapManager) standInNodeID() string {
	if p := m.stored.Netmap.ACL; p != nil && p.NodeID != "" {
		return p.NodeID
	}
	return nodeIDOf(m.self)
}

func nodeIDOf(key string) string {
	var public [32]byte
	raw, _ := hex.DecodeString(key)
	copy(public[:], raw)
	return control.GenerateNodeID(public)
}

func (m *netmapManager) askStandIn(ctx context.Context, where *control.StandIn, beat standin.BeatRequest) error {
	beat.Endpoints, beat.RelayHomes = []string{}, []string{}
	for _, e := range m.Endpoints() {
		beat.Endpoints = append(beat.Endpoints, net.JoinHostPort(e.IPAddress, strconv.FormatUint(uint64(e.Port), 10)))
	}
	if m.mux != nil {
		beat.RelayHomes = append(beat.RelayHomes, m.mux.RelayHomes()...)
	}
	ask := m.standIn.ask
	if ask == nil {
		ask = m.client.AskStandIn
	}
	answer, err := ask(ctx, where, beat)
	if err != nil {
		return err
	}
	return m.takeBeat(where, beat, answer)
}

// takeBeat verifies an answer of the stand-in, every part of it by the key it has to be from, and takes away what it says.
// One part that does not hold and none of it counts.
func (m *netmapManager) takeBeat(where *control.StandIn, asked standin.BeatRequest, answer *standin.Envelope) error {
	var beat standin.Beat
	if err := standin.Open(where.ServerKey, standin.TypeBeat, answer, &beat); err != nil {
		return fmt.Errorf("the answer: %w", err)
	}
	if beat.Nonce != asked.Nonce || beat.NodeID != asked.NodeID {
		return errors.New("the answer is to another question")
	}
	var grant standin.Grant
	if err := standin.Open(where.JudgeKey, standin.TypeGrant, beat.Grant, &grant); err != nil {
		return fmt.Errorf("the grant: %w", err)
	}
	if grant.Kind == standin.KindHome || grant.ServerKey != where.ServerKey {
		return errors.New("the grant is for another server")
	}
	var state standin.NodeState
	if err := standin.Open(where.HomeKey, standin.TypeNodeState, beat.State, &state); err != nil {
		return fmt.Errorf("home's word: %w", err)
	}
	if state.NodeID != asked.NodeID {
		return errors.New("home's word is about another node")
	}
	// Only the people grant lets anything be taken away, so with the other one the list is not even read.
	var list standin.List
	if grant.Kind == standin.KindPeople {
		if err := standin.Open(where.ServerKey, standin.TypeList, beat.List, &list); err != nil {
			return fmt.Errorf("the list: %w", err)
		}
		if list.Number != grant.Number {
			return errors.New("the list is of another grant")
		}
	}

	m.applyMu.Lock()
	defer m.applyMu.Unlock()
	if m.stored == nil || m.stored.Netmap.StandIn == nil || !sameJudges(m.stored.Netmap.StandIn, where) {
		return errors.New("home has said something else meanwhile")
	}
	if m.standInRuns() && m.standIn.notes.JudgeKey != where.JudgeKey {
		return errors.New("a grant of another judge runs")
	}
	if err := m.takeGrant(where.JudgeKey, grant); err != nil {
		return err
	}
	n := &m.standIn.notes
	if n.State == nil || state.MadeAt > n.State.MadeAt {
		n.State = &state
	}
	m.takeList(where.ServerKey, &list)
	m.standIn.live = make(map[string]standin.Live, len(beat.Live))
	for _, l := range beat.Live {
		m.standIn.live[normaliseKey(l.PublicKey)] = l
	}
	// Written down whatever becomes of the rest: a restart must not forget it.
	defer m.saveStandIn()
	return m.narrowNow()
}

func sameJudges(a, b *control.StandIn) bool {
	return a.ServerKey == b.ServerKey && a.JudgeKey == b.JudgeKey && a.HomeKey == b.HomeKey
}

// takeGrant accepts a grant that runs and is not older than one seen before.
func (m *netmapManager) takeGrant(judge string, grant standin.Grant) error {
	n := &m.standIn.notes
	if grant.Number <= n.HomeNumber || n.Grant != nil && n.Grant.Newer(grant) {
		return fmt.Errorf("grant %d (%s) is older than one seen before", grant.Number, grant.Kind)
	}
	now := latest(m.standInTime(), time.Unix(grant.IssuedAt, 0))
	if now.Unix() >= grant.NotAfter {
		return fmt.Errorf("grant %d has ended", grant.Number)
	}
	if n.Grant == nil || *n.Grant != grant {
		n.EndsAt = min(grant.NotAfter, now.Add(standin.GrantTime).Unix())
		n.Grant, n.JudgeKey = &grant, judge
	} else if now.Unix() >= n.EndsAt {
		return fmt.Errorf("grant %d has ended here", grant.Number)
	}
	m.learnTime(now)
	m.standIn.ran = true
	return nil
}

// takeList adds what is new. Nothing in a list takes a note back.
func (m *netmapManager) takeList(server string, list *standin.List) {
	n := &m.standIn.notes
	n.Taken = slices.Clone(n.Taken)
	for _, e := range list.Entries {
		keys := slices.Clone(e.Devices)
		person := e.ID
		if e.Kind == standin.EntryDevice {
			keys, person = append(keys, e.ID), ""
		}
		if e.ID == "" { // of a device that this node does not know
			continue
		}
		i := slices.IndexFunc(n.Taken, func(t takenAway) bool { return t.Server == server && t.Number == list.Number && t.N == e.N })
		if i < 0 {
			i = len(n.Taken)
			n.Taken = append(n.Taken, takenAway{Server: server, Number: list.Number, N: e.N})
		}
		t := &n.Taken[i]
		t.Person = cmp.Or(t.Person, person)
		all := append(slices.Clone(t.Keys), keys...)
		slices.Sort(all)
		t.Keys = slices.Compact(all)
	}
}

// narrowNow puts the document in force again with what is known now, if that changes anything.
func (m *netmapManager) narrowNow() error {
	n := &m.standIn.notes
	now := m.standInTime()
	vouched := latest(m.stored.trueAt(now), m.vouchedAt(now))
	bound := m.stored.bound()
	dark := m.Version() == 0 || m.FailedClosed()
	if dark && bound > 0 && now.Sub(vouched) >= bound {
		return fmt.Errorf("home's last word is %s old", now.Sub(vouched).Round(time.Minute))
	}
	n.VouchedAt = vouched.Unix()

	passes := m.passClockFor(m.stored.Netmap, m.stored.Later)
	at := m.passTime(passes)
	doc := m.judged(passes, at)
	m.mu.Lock()
	same := !dark && reflect.DeepEqual(doc, m.transportDocument)
	m.mu.Unlock()
	if !same {
		if err := m.install(doc, m.revokedKeys()); err != nil {
			return err
		}
	}
	m.passes = passes
	m.ended, _ = passes.ended(at)
	m.judgeLinks(at)
	m.stored.vouched = vouched
	m.confirmAge(now.Sub(vouched))
	m.sayStandIn(fmt.Sprintf("it stands in for home (grant %d, %s). Nothing can be added until home is back", n.Grant.Number, n.Grant.Kind))
	return nil
}

// confirmAge is Confirm for a time by standInTime. The staleness is measured with this computer's clock, which may be behind.
func (m *netmapManager) confirmAge(age time.Duration) {
	now := time.Now()
	if m.wall != nil { // a test
		now = m.wall()
	}
	m.Confirm(now.Add(-age))
}

// vouchedAt is until when the judge's grant and the stand-in keep the document true: until now, and not so late that it would
// outlive the last word from home itself by more than standInAlone. The time of home's word inside the answer does not count,
// because it stands still while home is dark, and everybody would be cut off after a day of it.
func (m *netmapManager) vouchedAt(now time.Time) time.Time {
	return earliest(now, m.stored.toldAt(now).Add(standInAlone-m.stored.bound()))
}

// stateNarrows is false for a word of home that is older than its document here in every way: that has it all already.
func stateNarrows(state *standin.NodeState, doc *control.NetmapResponse) bool {
	return state != nil && (state.Number >= doc.Version || state.MadeAt >= doc.GeneratedAtUnix)
}

// narrowedByStandIn takes away what home's word in state does not have, and what a stand-in took away. Where neither is known
// it returns the document it was given. Callers hold applyMu.
func (m *netmapManager) narrowedByStandIn(doc *control.NetmapResponse, state *standin.NodeState) *control.NetmapResponse {
	if stateNarrows(state, doc) {
		doc = narrowedByState(doc, state)
	}
	if taken := m.standIn.notes.Taken; len(taken) > 0 {
		out := closing{keys: map[string]bool{}, people: map[string]bool{}}
		for _, t := range taken {
			for _, key := range t.Keys {
				out.keys[normaliseKey(key)] = true
			}
			if t.Person != "" {
				out.people[t.Person] = true
			}
		}
		if out.keys[m.self] {
			return nothingOf(doc)
		}
		doc = without(doc, out)
	}
	if len(m.standIn.live) > 0 {
		doc = withAddresses(doc, m.standIn.live)
	}
	return doc
}

// withAddresses gives peers that are there already the addresses at which they were last heard.
func withAddresses(doc *control.NetmapResponse, live map[string]standin.Live) *control.NetmapResponse {
	const most = 8
	out := *doc
	out.Peers = slices.Clone(doc.Peers)
	for i := range out.Peers {
		p := &out.Peers[i]
		l, heard := live[normaliseKey(p.PublicKeyHex)]
		if !heard || p.Profile {
			continue
		}
		var endpoints []string
		for _, raw := range l.Endpoints {
			at, err := netip.ParseAddrPort(raw)
			a := at.Addr().Unmap()
			if err == nil && at.Port() != 0 && a.IsGlobalUnicast() && a.Zone() == "" && !isOverlayAddr(a) &&
				!slices.Contains(endpoints, raw) && len(endpoints) < most {
				endpoints = append(endpoints, raw)
			}
		}
		for _, raw := range p.Endpoints {
			if !slices.Contains(endpoints, raw) {
				endpoints = append(endpoints, raw)
			}
		}
		p.Endpoints = endpoints
		var homes []control.RelayHome
		for _, id := range l.RelayHomes {
			known := slices.ContainsFunc(doc.RelayCandidates, func(r control.RelayCandidate) bool { return r.RelayID == id })
			again := slices.ContainsFunc(homes, func(h control.RelayHome) bool { return h.RelayID == id })
			if known && !again && len(homes) < 2 {
				homes = append(homes, control.RelayHome{RelayID: id})
			}
		}
		if len(homes) > 0 {
			p.RelayHomes = homes
		}
	}
	return &out
}
