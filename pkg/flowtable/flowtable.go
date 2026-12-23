// Package flowtable remembers which flows are live, for the filters that let a reply through because of the
// packet that asked for it.
//
// Every operation on the packet path costs the same however many flows are held: expired flows are taken away a
// few at a time, from the end that was refreshed longest ago. Give all flows of one table the same lifetime, so
// that this end is also where the expired ones are.
//
// The table is bounded. When it is full, a new flow takes the place of the oldest flow of the owner that holds the
// most, an owner being the device a flow belongs to: a device that opens very many flows loses its own.
//
// A Table is not safe for concurrent use; the filter that holds it has a lock already.
package flowtable

import (
	"net/netip"
	"time"
)

// DefaultMax bounds a filter's table.
const DefaultMax = 65536

// reclaim is how many expired flows one Put takes away. More than one, so that a table shrinks while it is used; a
// constant, so that no packet pays for the flows of others.
const reclaim = 4

// Table holds flows named by K until they expire.
type Table[K comparable] struct {
	flows  map[K]*entry[K]
	owners map[netip.Addr]*chain[K]
	all    chain[K]
	max    int
}

// An entry is in two chains: every flow of the table, and the flows of its owner.
type entry[K comparable] struct {
	key     K
	owner   netip.Addr
	expires time.Time
	mark    uint8
	links   [2]struct{ older, newer *entry[K] }
}

const (
	inAll = iota
	inOwner
)

// New makes a table of at most max flows.
func New[K comparable](max int) *Table[K] {
	return &Table[K]{
		flows: make(map[K]*entry[K]), owners: make(map[netip.Addr]*chain[K]),
		all: chain[K]{which: inAll}, max: max,
	}
}

// Put adds a flow of owner, or refreshes it, and makes it live until expires. The mark is the caller's own note about
// the flow. It reports whether a live flow had to make room.
func (t *Table[K]) Put(key K, owner netip.Addr, now, expires time.Time, mark uint8) (evicted bool) {
	for i := 0; i < reclaim && t.all.oldest != nil && !now.Before(t.all.oldest.expires); i++ {
		t.remove(t.all.oldest)
	}
	if e, ok := t.flows[key]; ok {
		if e.owner == owner {
			e.expires, e.mark = expires, mark
			t.all.renew(e)
			t.owners[owner].renew(e)
			return false
		}
		t.remove(e)
	}
	if t.all.n >= t.max {
		oldest := t.largest().oldest
		evicted = now.Before(oldest.expires)
		t.remove(oldest)
	}
	c := t.owners[owner]
	if c == nil {
		c = &chain[K]{which: inOwner}
		t.owners[owner] = c
	}
	e := &entry[K]{key: key, owner: owner, expires: expires, mark: mark}
	t.flows[key] = e
	t.all.add(e)
	c.add(e)
	return evicted
}

// Live reports whether the flow is there and has not expired.
func (t *Table[K]) Live(key K, now time.Time) bool {
	e, ok := t.flows[key]
	return ok && now.Before(e.expires)
}

// Mark is the mark of a live flow, 0 if there is none.
func (t *Table[K]) Mark(key K, now time.Time) uint8 {
	if e, ok := t.flows[key]; ok && now.Before(e.expires) {
		return e.mark
	}
	return 0
}

// Delete takes the flow away, if it is there.
func (t *Table[K]) Delete(key K) {
	if e, ok := t.flows[key]; ok {
		t.remove(e)
	}
}

// Len is how many flows are held, expired ones not yet taken away included.
func (t *Table[K]) Len() int { return len(t.flows) }

// Keep removes every flow that keep refuses. It visits the whole table, so it is not for the packet path.
func (t *Table[K]) Keep(keep func(key K, expires time.Time) bool) {
	for key, e := range t.flows {
		if !keep(key, e.expires) {
			t.remove(e)
		}
	}
}

// largest finds the owner with the most flows. It looks at every owner, which are devices of one mesh, and only
// when the whole table is full.
func (t *Table[K]) largest() *chain[K] {
	var most *chain[K]
	for _, c := range t.owners {
		if most == nil || c.n > most.n {
			most = c
		}
	}
	return most
}

func (t *Table[K]) remove(e *entry[K]) {
	delete(t.flows, e.key)
	t.all.take(e)
	c := t.owners[e.owner]
	c.take(e)
	if c.n == 0 {
		delete(t.owners, e.owner)
	}
}

// chain is a doubly linked list in order of the last Put.
type chain[K comparable] struct {
	which          int
	oldest, newest *entry[K]
	n              int
}

func (c *chain[K]) add(e *entry[K]) {
	l := &e.links[c.which]
	l.older, l.newer = c.newest, nil
	if c.newest == nil {
		c.oldest = e
	} else {
		c.newest.links[c.which].newer = e
	}
	c.newest = e
	c.n++
}

func (c *chain[K]) take(e *entry[K]) {
	l := &e.links[c.which]
	if l.older == nil {
		c.oldest = l.newer
	} else {
		l.older.links[c.which].newer = l.newer
	}
	if l.newer == nil {
		c.newest = l.older
	} else {
		l.newer.links[c.which].older = l.older
	}
	l.older, l.newer = nil, nil
	c.n--
}

func (c *chain[K]) renew(e *entry[K]) {
	if c.newest == e {
		return
	}
	c.take(e)
	c.add(e)
}
