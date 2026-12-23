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
	refused map[string]refusals // by person and reason
}

type refusals struct {
	written time.Time
	since   int // not written since then
}

func newOutput(record io.Writer, logf func(string, ...any)) *output {
	o := &output{record: record, logf: logf, queue: make(chan func(), 1024), refused: make(map[string]refusals)}
	go func() {
		for write := range o.queue {
			write()
		}
	}()
	return o
}

func (o *output) add(write func()) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.lost > 0 {
		lost := o.lost
		select {
		case o.queue <- func() { o.logf("%d lines are missing here: the output was blocked", lost) }:
			o.lost = 0
		default:
		}
	}
	select {
	case o.queue <- write:
	default:
		o.lost++
	}
}

func (o *output) Logf(format string, args ...any) {
	text := fmt.Sprintf(format, args...)
	o.add(func() { o.logf("%s", text) })
}

// flush waits until everything is written, but not for long.
func (o *output) flush() {
	done := make(chan struct{})
	o.add(func() { close(done) })
	select {
	case <-done:
	case <-time.After(time.Second):
	}
}

type event struct {
	At      time.Time `json:"at"`
	Event   string    `json:"event"`
	Reason  string    `json:"reason,omitempty"`
	Person  string    `json:"person"`
	Device  string    `json:"device"`
	Address string    `json:"address"`
	Control bool      `json:"control"`
	Free    bool      `json:"without_asking"`
	Skipped int       `json:"skipped,omitempty"` // the same refusals since the last line about them
}

// Record writes a line about a visit. Of the same refusals of one person it writes one a minute, or a browser that
// tries in a loop would fill the disk.
func (o *output) Record(what, why string, e event) {
	e.At, e.Event, e.Reason = time.Now().UTC(), what, why
	if what == "refused" {
		word, _, _ := strings.Cut(why, " ")
		key := e.Person + " " + word
		o.mu.Lock()
		before := o.refused[key]
		if time.Since(before.written) < time.Minute {
			before.since++
			o.refused[key] = before
			o.mu.Unlock()
			return
		}
		o.refused[key] = refusals{written: time.Now()}
		o.mu.Unlock()
		e.Skipped = before.since
	}
	line, _ := json.Marshal(e)
	o.add(func() {
		if _, err := o.record.Write(append(line, '\n')); err != nil {
			o.logf("the record of visits cannot be written: %v", err)
		}
	})
}
