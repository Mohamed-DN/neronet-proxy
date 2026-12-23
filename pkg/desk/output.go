package desk

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

// output writes the record of visits and the messages of the program. Nobody waits for it: a terminal that is paused,
// or a log that takes nothing more, must not keep a visit open. What does not fit in the queue is counted.
type output struct {
	record io.Writer
	logf   func(string, ...any)
	queue  chan func()

	mu      sync.Mutex
	lost    int
	refused map[string]*refusals // of the last minute, by person, device and reason
}

type refusals struct {
	last    event
	skipped int
}

func newOutput(record io.Writer, logf func(string, ...any)) *output {
	o := &output{record: record, logf: logf, queue: make(chan func(), 1024), refused: make(map[string]*refusals)}
	go func() {
		for write := range o.queue {
			write()
		}
	}()
	return o
}

// add queues something to be written that stands for so many lines.
func (o *output) add(lines int, write func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.lost > 0 {
		lost := o.lost
		select {
		case o.queue <- func() {
			o.logf("%d lines are missing here: the output was blocked", lost)
			o.write(event{At: time.Now().UTC(), Event: "lines-missing", Skipped: lost})
		}:
			o.lost = 0
		default:
		}
	}
	select {
	case o.queue <- write:
	default:
		o.lost += lines
	}
}

func (o *output) Logf(format string, args ...any) {
	text := fmt.Sprintf(format, args...)
	o.add(1, func() { o.logf("%s", text) })
}

// flush waits until everything is written, but not for long.
func (o *output) flush() {
	o.mu.Lock()
	var open []string
	for key := range o.refused {
		open = append(open, key)
	}
	o.mu.Unlock()
	for _, key := range open {
		o.count(key)
	}
	done := make(chan struct{})
	o.add(0, func() { close(done) })
	select {
	case <-done:
	case <-time.After(time.Second):
	}
}

type event struct {
	At      time.Time `json:"at"`
	Event   string    `json:"event"`
	Reason  string    `json:"reason,omitempty"`
	Person  string    `json:"person,omitempty"`
	Device  string    `json:"device,omitempty"`
	Address string    `json:"address,omitempty"`
	Control bool      `json:"control"`
	Free    bool      `json:"without_asking"`
	Skipped int       `json:"skipped,omitempty"` // how many lines this one stands for
}

// Record writes a line about a visit. Of the same refusals within a minute it writes the first, and then how many more
// there were: a browser that tries in a loop would fill the disk.
func (o *output) Record(what, why string, e event) {
	e.At, e.Event, e.Reason = time.Now().UTC(), what, why
	if what == "refused" {
		word, _, _ := strings.Cut(why, " ")
		key := strings.Join([]string{e.Person, e.Device, word}, " ")
		o.mu.Lock()
		r := o.refused[key]
		if r != nil {
			r.last = e
			r.skipped++
		} else {
			o.refused[key] = &refusals{}
			time.AfterFunc(time.Minute, func() { o.count(key) })
		}
		o.mu.Unlock()
		if r != nil {
			return
		}
	}
	o.add(1, func() { o.write(e) })
}

// count ends the minute of some refusals and says how many were not written.
func (o *output) count(key string) {
	o.mu.Lock()
	r := o.refused[key]
	delete(o.refused, key)
	o.mu.Unlock()
	if r != nil && r.skipped > 0 {
		r.last.Skipped = r.skipped
		o.add(r.skipped, func() { o.write(r.last) })
	}
}

func (o *output) write(e event) {
	line, _ := json.Marshal(e)
	if _, err := o.record.Write(append(line, '\n')); err != nil {
		o.logf("the record of visits cannot be written: %v", err)
	}
}
