// Not part of gVisor: added for NeroNet, see ../PATCHES.md.

package tcp

import (
	"time"

	"gvisor.dev/gvisor/pkg/tcpip"
	"gvisor.dev/gvisor/pkg/tcpip/seqnum"
)

const (
	// measuredRounds is how many round trips the measurements look back.
	measuredRounds = 10
	// measuredLoss is the share of data sent again from which on a loss means that the line is full. Radio links lose
	// less than that for reasons of their own. BBR draws the line at 2 % too.
	measuredLoss = 0.02
	// measuredEnding is for how many rounds the first doubling goes on slowly once a queue grows.
	measuredEnding = 5
	// measuredStanding is for how long a queue may stand.
	measuredStanding = 3 * time.Second
	// measuredJudged is after how many rounds a smaller window must have made round trips shorter.
	measuredJudged = 5
	// measuredMinRound keeps a round long enough to measure a rate on a line with hardly any delay.
	measuredMinRound = 10 * time.Millisecond
)

// measuredState is a congestion control for lines that lose a few packets without being full, such as radio links.
// Reno takes every loss for a full line and halves its window: at 50 ms and one lost packet in a thousand it uses less
// than a tenth of a fast line. This one measures the rate at which data arrives and the shortest round trip, as
// Westwood and BBR do, and after a loss goes back to what those two say the line holds.
//
// It never goes below what Reno would keep, and while too much is lost it is Reno. It differs from Reno in three more
// ways: it ends the first doubling when a queue begins to grow, it grows faster while nothing waits in a queue, and it
// empties a queue that has stood for some seconds.
type measuredState struct {
	renoState

	una       seqnum.Value
	delivered int64 // bytes acknowledged in order; those acknowledged selectively come on top

	// The round that is going on.
	start     tcpip.MonotonicTime
	startSent uint64 // segments sent again before it
	startGot  int64  // bytes delivered before it
	fastest   time.Duration

	// The rounds before it. Each array is a ring, and round counts the rounds.
	round int
	rate  [measuredRounds]float64 // bytes per second
	got   [measuredRounds]int64   // bytes delivered
	again [measuredRounds]int64   // bytes sent again

	last   time.Duration       // the shortest round trip of the last round
	min    time.Duration       // and of the connection, until a timeout or judge says otherwise
	calm   int                 // rounds since a loss
	queued tcpip.MonotonicTime // since when a queue has stood without a loss
	ending int                 // rounds since a queue began to grow during the first doubling
	before time.Duration       // the round trip when the window was last cut, 0 once that was judged
	least  time.Duration       // the shortest one since
	since  int                 // the round in which it was cut
	credit int                 // acknowledged packets that growth has not counted yet
}

func newMeasuredCC(s *sender) *measuredState {
	return &measuredState{renoState: renoState{s: s}, una: s.SndUna, start: s.ep.stack.Clock().NowMonotonic()}
}

func (m *measuredState) deliveredNow() int64 {
	return m.delivered + int64(m.s.ep.scoreboard.Sacked())
}

func (m *measuredState) sentAgain() uint64 { return m.s.ep.stats.SendErrors.Retransmits.Value() }

// acknowledged is called for every acknowledgement that moves the window, also during a recovery.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) acknowledged(rtt time.Duration) {
	s := m.s
	m.delivered += int64(m.una.Size(s.SndUna))
	m.una = s.SndUna
	if rtt > 0 && rtt != unknownRTT {
		if m.min == 0 || rtt < m.min {
			m.min = rtt
		}
		if m.fastest == 0 || rtt < m.fastest {
			m.fastest = rtt
		}
	}

	s.rtt.Lock()
	length := max(s.rtt.TCPRTTState.SRTT, measuredMinRound)
	s.rtt.Unlock()
	now := s.ep.stack.Clock().NowMonotonic()
	took := now.Sub(m.start)
	if took < length {
		return
	}
	got, sent := m.deliveredNow(), m.sentAgain()
	i := m.round % measuredRounds
	m.got[i] = got - m.startGot
	m.rate[i] = float64(m.got[i]) / took.Seconds()
	m.again[i] = int64(sent-m.startSent) * int64(s.MaxPayloadSize)
	m.round++
	m.start, m.startGot, m.startSent = now, got, sent
	m.last, m.fastest = m.fastest, 0
	m.calm++
	if s.Ssthresh != InitialSsthresh {
		m.drain(now)
		return
	}
	// The first doubling. Where the queue is long, going on until it loses packets would lose a whole window of them at
	// once, which takes seconds to repair. So once a queue grows, the window grows more slowly for some rounds and then
	// the doubling ends, unless the queue was somebody else's and is gone again (HyStart++, RFC 9406).
	switch {
	case m.noQueue():
		m.ending = 0
	case m.ending == measuredEnding:
		s.Ssthresh = s.SndCwnd
	default:
		m.ending++
	}
}

// drain empties a queue that has stood for a while without losing anything. Reno would keep it full for as long as the
// transfer lasts: everything else on the line waits behind it, and a new connection hardly gets a share.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) drain(now tcpip.MonotonicTime) {
	m.judge()
	if m.noQueue() || m.queued == (tcpip.MonotonicTime{}) {
		m.queued = now
	}
	if now.Sub(m.queued) < measuredStanding {
		return
	}
	m.queued = now
	if holds := max(m.s.SndCwnd/2, m.window(), 2); holds < m.s.SndCwnd && !m.s.FastRecovery.Active {
		m.cut(holds)
		m.s.SndCwnd, m.s.Ssthresh = holds, holds
	}
}

// cut remembers the round trip before the window goes down to holds, for judge.
func (m *measuredState) cut(holds int) {
	if m.before == 0 && holds <= m.s.SndCwnd*3/4 && !m.noQueue() {
		m.before, m.least, m.since = m.last, m.last, m.round
	}
}

// judge looks whether round trips became clearly shorter after the window was cut. If not, no queue of ours made them
// long: the way is longer now, as when a phone changes networks, or the queue is somebody else's. Then they are as
// short as they get.
func (m *measuredState) judge() {
	if m.before == 0 {
		return
	}
	if m.last > 0 {
		m.least = min(m.least, m.last)
	}
	if m.round-m.since < measuredJudged {
		return
	}
	if m.least > m.before-(m.before-m.min)/4 {
		m.min = m.least
	}
	m.before = 0
}

// noQueue says whether round trips are as short as they get, so that no packets of ours wait anywhere.
func (m *measuredState) noQueue() bool {
	return m.last > 0 && m.last <= m.min+max(m.min/4, 2*time.Millisecond)
}

// window is how many packets the line holds without a queue, 0 while nothing was measured.
func (m *measuredState) window() int {
	best := 0.0
	for _, r := range m.rate {
		best = max(best, r)
	}
	return int(best*m.min.Seconds()) / m.s.MaxPayloadSize
}

// full says whether so much is lost that the line must be full.
func (m *measuredState) full() bool {
	again := int64(m.sentAgain()-m.startSent) * int64(m.s.MaxPayloadSize)
	got := m.deliveredNow() - m.startGot
	for i := range m.got {
		again += m.again[i]
		got += m.got[i]
	}
	return float64(again) > measuredLoss*float64(got)
}

// Update implements congestionControl.Update.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) Update(packetsAcked int, _ time.Duration) {
	s := m.s
	if m.ending > 0 && s.Ssthresh == InitialSsthresh {
		m.grow(packetsAcked, 2)
		return
	}
	if s.SndCwnd < s.Ssthresh {
		if packetsAcked = m.updateSlowStart(packetsAcked); packetsAcked == 0 {
			return
		}
	}
	if m.noQueue() && s.SndCwnd < m.window()*9/8+InitialCwnd && !m.full() {
		// A sixteenth of the window each round, and up to a quarter when nothing was lost for four. Not far beyond what
		// was measured: a short queue would overflow before a longer round trip shows it.
		m.grow(packetsAcked, 4-min(m.calm/2, 2))
		return
	}
	m.updateCongestionAvoidance(packetsAcked)
}

// grow widens the window by a part of what was acknowledged: a quarter with shift 2, a sixteenth with 4.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) grow(packetsAcked, shift int) {
	m.credit += packetsAcked
	m.s.SndCwnd += m.credit >> shift
	m.credit &= 1<<shift - 1
}

// HandleLossDetected implements congestionControl.HandleLossDetected.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) HandleLossDetected() {
	m.calm, m.queued = 0, tcpip.MonotonicTime{}
	m.reduceSlowStartThreshold()
	if !m.full() {
		m.s.Ssthresh = max(m.s.Ssthresh, min(m.s.SndCwnd, m.window()))
	}
	m.cut(m.s.Ssthresh)
}

// HandleRTOExpired implements congestionControl.HandleRTOExpired.
//
// +checklocks:m.s.ep.mu
func (m *measuredState) HandleRTOExpired() {
	if !m.s.timedOut {
		// Not again until everything sent before the first timeout is acknowledged. RFC 5681, section 3.1, asks this only
		// for a segment that times out more than once; here it holds for the others sent before it too.
		m.HandleLossDetected()
	}
	m.s.SndCwnd = 1
	// Silence can mean that the device changed networks. With one packet on its way no queue of ours is left, so the
	// next round trips are honest.
	m.min, m.before = 0, 0
}
