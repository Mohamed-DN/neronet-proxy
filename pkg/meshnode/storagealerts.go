package meshnode

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// What is wrong with the storage on this computer, for the people who run the network (ADR 0059).
//
// NeroFS keeps one list of what is wrong now and sends the whole of it to a unix socket of the node: one line of
// JSON, answered with one line that says whether it was taken. The node adds it to its heartbeat. It knows nothing
// about the codes and says nothing back about the network, so the socket gives neither side a hold on the other.

// StorageCapability tells the control plane that this node listens for a storage server.
const StorageCapability = "storage-alerts-v1"

const (
	// storageMaxLine bounds one list, storageMaxOpen the problems in it, storageMaxServers the servers of one computer.
	storageMaxLine    = 64 << 10
	storageMaxOpen    = 256
	storageMaxServers = 4
	storageMaxClients = 8
	storageTime       = 5 * time.Second
	// storageFresh is how long a list speaks for its server, which repeats it every minute. The control plane takes
	// one that is older for the silence of the server.
	storageFresh = 5 * time.Minute
	// storageEnded is how long the last word of a server that ends is repeated, in case the control plane is away then.
	storageEnded = 2 * time.Hour
	// storageOrder is how long an older list is refused. A clock that was set back makes every new list look old, and they
	// must be taken again before their server counts as silent.
	storageOrder = 2 * time.Minute
)

var (
	storageID   = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	storageCode = regexp.MustCompile(`^[a-z0-9-]{1,48}$`)
)

type storageList struct {
	Version int                      `json:"version"`
	Server  string                   `json:"server"`
	At      int64                    `json:"at"`
	Open    []control.StorageProblem `json:"open"`
	// Ends announces silence on purpose: storageOff or storageStopped. Any other word is that of a newer server.
	Ends string `json:"ends"`
}

func (l *storageList) check() error {
	switch {
	case l.Version != 1:
		return errors.New("version is not 1")
	case !storageID.MatchString(l.Server):
		return errors.New("server is not an id")
	case l.Open == nil:
		// A list that is missing is not an empty one: nothing would then look like "all is well".
		return errors.New("open is missing")
	case len(l.Open) > storageMaxOpen:
		return fmt.Errorf("more than %d problems", storageMaxOpen)
	}
	for _, p := range l.Open {
		if !storageCode.MatchString(p.Code) || !storageCode.MatchString(p.Severity) || len(p.Severity) > 16 ||
			!storageID.MatchString(p.Subject) || p.Since < 0 || p.Since > 1<<53-1 {
			return errors.New("a problem is not in the form code, severity, since, subject")
		}
	}
	return nil
}

const (
	storageOff     = "off"
	storageStopped = "stopped"
)

type heldStorageList struct {
	storageList
	heard time.Time
}

// speaks is whether the list still stands for its server after this time.
func (h heldStorageList) speaks(age time.Duration) bool {
	if h.Ends != "" {
		return age <= storageEnded
	}
	return age <= storageFresh
}

// storageAlerts is the last list of each storage server on this computer. A nil one holds nothing.
type storageAlerts struct {
	mu   sync.Mutex
	held map[string]heldStorageList
}

func newStorageAlerts() *storageAlerts { return &storageAlerts{held: map[string]heldStorageList{}} }

func (s *storageAlerts) take(l storageList, now time.Time) error {
	if err := l.check(); err != nil {
		return err
	}
	if l.Ends != storageOff && l.Ends != storageStopped {
		l.Ends = ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, h := range s.held {
		if !h.speaks(now.Sub(h.heard)) {
			delete(s.held, id)
		}
	}
	if h, ok := s.held[l.Server]; ok && l.At < h.At && now.Sub(h.heard) <= storageOrder {
		return errors.New("older than the last one")
	} else if !ok && len(s.held) >= storageMaxServers && !s.dropEnded() {
		return fmt.Errorf("more than %d storage servers", storageMaxServers)
	}
	s.held[l.Server] = heldStorageList{storageList: l, heard: now}
	return nil
}

// dropEnded makes room for a server: the one that said long ago that it ends goes first. The caller holds the lock.
func (s *storageAlerts) dropEnded() bool {
	oldest := ""
	for id, h := range s.held {
		if h.Ends != "" && (oldest == "" || h.heard.Before(s.held[oldest].heard)) {
			oldest = id
		}
	}
	delete(s.held, oldest)
	return oldest != ""
}

// report adds the lists that still speak for their servers to a heartbeat.
func (s *storageAlerts) report(request *control.HeartbeatRequest) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, h := range s.held {
		if age := now.Sub(h.heard); h.speaks(age) {
			request.Storage = append(request.Storage, control.StorageReport{Server: h.Server, AgeSeconds: int(age.Seconds()), Open: h.Open, Ends: h.Ends})
		}
	}
	slices.SortFunc(request.Storage, func(a, b control.StorageReport) int { return strings.Compare(a.Server, b.Server) })
}

type storageAnswer struct {
	Taken  bool   `json:"taken"`
	Reason string `json:"reason,omitempty"`
}

// serve takes lists on a unix socket until ctx ends. The socket is the access control, as for whois.
func (s *storageAlerts) serve(ctx context.Context, path, group string) error {
	ln, err := listenWhois(path, group, 0)
	if err != nil {
		return fmt.Errorf("storage alerts socket %s: %w", path, err)
	}
	context.AfterFunc(ctx, func() { _ = ln.Close() })
	go func() {
		slots := make(chan struct{}, storageMaxClients)
		for {
			conn, err := ln.Accept()
			if err != nil {
				if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
					return
				}
				log.Printf("[SOVEREIGN-NODE] Storage alerts socket: %v", err)
				time.Sleep(100 * time.Millisecond)
				continue
			}
			select {
			case slots <- struct{}{}:
				go func() {
					defer func() { <-slots }()
					s.answer(conn)
				}()
			default:
				_ = conn.Close()
			}
		}
	}()
	return nil
}

func (s *storageAlerts) answer(conn net.Conn) {
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(storageTime))
	var list storageList
	raw, err := bufio.NewReaderSize(conn, storageMaxLine).ReadSlice('\n')
	if errors.Is(err, bufio.ErrBufferFull) {
		err = fmt.Errorf("longer than %d bytes", storageMaxLine)
	}
	if err == nil {
		err = json.Unmarshal(raw, &list)
	}
	if err == nil {
		err = s.take(list, time.Now())
	}
	out := storageAnswer{Taken: err == nil}
	if err != nil {
		out.Reason = err.Error()
	}
	if line, err := json.Marshal(out); err == nil {
		_, _ = conn.Write(append(line, '\n'))
	}
}

func withStorage(c control.CapabilityDesc, listens bool) control.CapabilityDesc {
	if !listens {
		return c
	}
	c.Capabilities = append(slices.Clone(c.Capabilities), StorageCapability)
	return c
}

// listenForStorage opens the socket the operator named. The mesh goes on without it.
func (p Params) listenForStorage(ctx context.Context) *storageAlerts {
	if p.StorageSocket == "" {
		return nil
	}
	s := newStorageAlerts()
	go untilOpen(ctx, socketRetry, "Listening for the alerts of a storage server on "+p.StorageSocket, func() error {
		return s.serve(ctx, p.StorageSocket, p.WhoisGroup)
	})
	return s
}

const socketRetry = 15 * time.Second

// untilOpen opens a socket for the services of this computer, again and again until it works: the group or the directory
// it needs is often made by the installation of that service, after the node has started.
func untilOpen(ctx context.Context, every time.Duration, done string, open func() error) {
	said := ""
	for {
		err := open()
		if err == nil {
			log.Printf("[SOVEREIGN-NODE] %s", done)
			return
		}
		if err.Error() != said {
			said = err.Error()
			log.Printf("[SOVEREIGN-NODE] %v; trying again every %v", err, every)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(every):
		}
	}
}
