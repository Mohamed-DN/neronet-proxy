package serversetup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Account is the first person of the server. It is handed to the server and not kept.
type Account struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

var usernameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$`)

// minPassword is what the server asks of the first account too (console/backend/scripts/first-setup.js).
const minPassword = 12

func (a Account) check() error {
	if !usernameRE.MatchString(a.Username) {
		return &Problem{Code: "bad_username"}
	}
	if len([]rune(a.Password)) < minPassword || len(a.Password) > 1024 {
		return &Problem{Code: "bad_password"}
	}
	return nil
}

// Steps are what an installation goes through, in order. The guide shows them as they pass.
var Steps = []string{"files", "download", "start", "account", "phones", "backup"}

// Status is what the guide shows.
type Status struct {
	Phase   string   `json:"phase"` // new, working, failed, ready
	Task    string   `json:"task,omitempty"`
	Step    string   `json:"step,omitempty"`
	Problem *Problem `json:"problem,omitempty"`
	Log     string   `json:"log,omitempty"` // what the engine said, when something failed
	URL     string   `json:"url,omitempty"`
	Record  *Record  `json:"server,omitempty"`
	Version string   `json:"version"`
}

// Installer looks after the server in one folder.
type Installer struct {
	Dir     string
	Version string
	Images  Images
	Engine  Engine

	mu     sync.Mutex
	status Status
	busy   bool
	wait   time.Duration // between two looks at the gateway; a test shortens it
}

// Open reads what is in the folder.
func Open(dir, version string, img Images, engine Engine) (*Installer, error) {
	rec, err := loadRecord(dir)
	if err != nil {
		return nil, err
	}
	i := &Installer{Dir: dir, Version: version, Images: img, Engine: engine, wait: 2 * time.Second}
	i.status = Status{Phase: "new", Version: version, Record: rec}
	if rec != nil && rec.Ready {
		i.status.Phase, i.status.URL = "ready", rec.URL()
	}
	return i, nil
}

// Status is where things stand.
func (i *Installer) Status() Status {
	i.mu.Lock()
	defer i.mu.Unlock()
	return i.status
}

func (i *Installer) set(change func(*Status)) {
	i.mu.Lock()
	defer i.mu.Unlock()
	change(&i.status)
}

// begin claims the installer for one task at a time.
func (i *Installer) begin(task string) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.busy {
		return &Problem{Code: "busy"}
	}
	i.busy = true
	i.status.Phase, i.status.Task, i.status.Step, i.status.Problem, i.status.Log = "working", task, "", nil, ""
	return nil
}

func (i *Installer) end(err error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.busy = false
	if err == nil {
		i.status.Phase, i.status.Step = "ready", ""
		return
	}
	i.status.Phase = "failed"
	var f *failure
	if errors.As(err, &f) {
		i.status.Log = f.output
	}
	if !errors.As(err, &i.status.Problem) {
		i.status.Problem = &Problem{Code: "failed_" + i.status.Step, Detail: err.Error()}
	}
}

// failure is an engine command that went wrong, with what it printed.
type failure struct {
	err    error
	output string
}

func (f *failure) Error() string { return f.err.Error() }
func (f *failure) Unwrap() error { return f.err }

func (i *Installer) compose(ctx context.Context, s Settings, stdin string, args ...string) (string, error) {
	out, err := i.Engine.Compose(ctx, i.Dir, composeFiles(s), stdin, args...)
	if err != nil {
		return out, &failure{err: err, output: shorten(out)}
	}
	return out, nil
}

// shorten keeps the end of a long output, which is where the reason is.
func shorten(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 4000 {
		s = "…" + s[len(s)-4000:]
	}
	return s
}

// Install starts the installation and returns at once; Status follows it. It can be run again after a failure: what
// is there is kept.
func (i *Installer) Install(ctx context.Context, s Settings, a Account) error {
	s, err := s.Clean()
	if err != nil {
		return err
	}
	if err := a.check(); err != nil {
		return err
	}
	if err := i.Engine.Check(ctx); err != nil {
		return err
	}
	if rec := i.Status().Record; rec != nil && rec.Ready {
		return &Problem{Code: "already_there"}
	}
	if err := i.begin("install"); err != nil {
		return err
	}
	go func() { i.end(i.install(context.WithoutCancel(ctx), s, a)) }()
	return nil
}

func (i *Installer) install(ctx context.Context, s Settings, a Account) error {
	i.step("files")
	rec := Record{Settings: s, Version: i.Version}
	if err := os.MkdirAll(i.Dir, 0o700); err != nil {
		return err
	}
	if err := writeFiles(i.Dir, s, i.Images); err != nil {
		return err
	}
	if err := i.remember(rec); err != nil {
		return err
	}
	if err := i.start(ctx, s); err != nil {
		return err
	}
	i.step("account")
	// "in_use" is an installation that failed after somebody had already signed in: the account is theirs.
	if _, err := i.firstSetup(ctx, s, map[string]any{"username": a.Username, "password": a.Password}); err != nil {
		return err
	}
	i.step("phones")
	if err := i.nameGateway(ctx, s); err != nil {
		return err
	}
	i.step("backup")
	if _, err := i.compose(ctx, s, "", "--profile", "backup", "up", "--detach", "--no-build", "backup"); err != nil {
		return err
	}
	rec.Ready = true
	return i.remember(rec)
}

func (i *Installer) step(name string) { i.set(func(s *Status) { s.Step = name }) }

func (i *Installer) remember(r Record) error {
	if err := r.save(i.Dir); err != nil {
		return err
	}
	i.set(func(s *Status) { s.Record, s.URL = &r, r.URL() })
	return nil
}

// start downloads what is missing and brings the server up, with the gateway for phones.
func (i *Installer) start(ctx context.Context, s Settings) error {
	i.step("download")
	down, cancel := context.WithTimeout(ctx, time.Hour)
	defer cancel()
	if _, err := i.compose(down, s, "", "--profile", "backup", "pull", "--quiet", "--policy", "missing"); err != nil {
		return err
	}
	i.step("start")
	up, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	_, err := i.compose(up, s, "", "up", "--detach", "--no-build", "--wait", "--wait-timeout", "600", "--remove-orphans")
	if err != nil && s.Reach == Anywhere {
		// The usual reason on a public server, and one that no log line says in words a person can use.
		if log, e := i.compose(ctx, s, "", "logs", "--no-log-prefix", "--tail", "40", "acme"); e == nil && !strings.Contains(log, "acme: published ") {
			return errors.Join(&Problem{Code: "no_certificate", Detail: s.Address}, &failure{err: err, output: shorten(log)})
		}
	}
	return err
}

type setupAnswer struct {
	Account string `json:"account"`
	Gateway string `json:"gateway"`
}

// firstSetup hands something to the server on standard input: nothing of it is in a file or a process list.
func (i *Installer) firstSetup(ctx context.Context, s Settings, what map[string]any) (*setupAnswer, error) {
	in, err := json.Marshal(what)
	if err != nil {
		return nil, err
	}
	out, err := i.compose(ctx, s, string(in), "exec", "--no-TTY", "backend", "node", "scripts/first-setup.js")
	if err != nil {
		return nil, err
	}
	for line := range strings.Lines(out) {
		if body, ok := strings.CutPrefix(strings.TrimSpace(line), "NERONET-SETUP "); ok {
			var a setupAnswer
			if err := json.Unmarshal([]byte(body), &a); err != nil {
				return nil, err
			}
			return &a, nil
		}
	}
	return nil, errNoAnswer
}

var nodeIDRE = regexp.MustCompile(`Node ID: ([A-Za-z0-9_-]+)`)

// nameGateway tells the server which device phones connect through: the one it runs itself.
func (i *Installer) nameGateway(ctx context.Context, s Settings) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for {
		log, err := i.compose(ctx, s, "", "logs", "--no-log-prefix", "gateway")
		if err != nil {
			return err
		}
		if all := nodeIDRE.FindAllStringSubmatch(log, -1); len(all) > 0 {
			answer, err := i.firstSetup(ctx, s, map[string]any{"gateway": map[string]string{
				"node_id": all[len(all)-1][1], "endpoint": net.JoinHostPort(s.Address, "51820"),
			}})
			if err != nil {
				return err
			}
			if answer.Gateway == "set" {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return &failure{err: errNoAnswer, output: shorten(log)}
		case <-time.After(i.wait):
		}
	}
}

// Finding is one thing the guide says about the machine before it installs.
type Finding struct {
	Problem
	Stops bool `json:"stops"` // the installation cannot work until it is put right
}

// Look finds what would go wrong with these choices. It asks nobody outside but the name servers this machine
// already uses.
func (i *Installer) Look(ctx context.Context, s Settings) ([]Finding, error) {
	s, err := s.Clean()
	if err != nil {
		return nil, err
	}
	found := []Finding{}
	add := func(stops bool, code, detail string) {
		found = append(found, Finding{Problem{Code: code, Detail: detail}, stops})
	}
	if err := i.Engine.Check(ctx); err != nil {
		var p *Problem
		if !errors.As(err, &p) {
			return nil, err
		}
		add(true, p.Code, p.Detail)
	}
	mine := localAddresses()
	ports := []string{"tcp:80", "tcp:443", "udp:51820"}
	if s.Reach == Home {
		ports = []string{"tcp:8443", "udp:51820"}
		if !mine[netip.MustParseAddr(s.Address)] {
			add(true, "not_this_machine", s.Address)
		}
	} else {
		lookup, cancel := context.WithTimeout(ctx, 10*time.Second)
		ips, err := net.DefaultResolver.LookupNetIP(lookup, "ip", s.Address)
		cancel()
		here := false
		var said []string
		for _, ip := range ips {
			here = here || mine[ip.Unmap()]
			said = append(said, ip.Unmap().String())
		}
		switch {
		case err != nil || len(ips) == 0:
			add(true, "name_unknown", s.Address)
		case !here:
			// Behind a router, which is the usual case at home: the name leads to the router.
			add(false, "behind_router", strings.Join(said, ", "))
		}
	}
	// A server that was started before holds the ports itself.
	if i.Status().Record == nil {
		for _, p := range ports {
			if !portFree(p) {
				add(true, "port_taken", strings.TrimPrefix(strings.TrimPrefix(p, "tcp:"), "udp:"))
			}
		}
	}
	return found, nil
}

func portFree(p string) bool {
	kind, port, _ := strings.Cut(p, ":")
	var c interface{ Close() error }
	var err error
	if kind == "udp" {
		c, err = net.ListenPacket("udp4", ":"+port)
	} else {
		c, err = net.Listen("tcp4", ":"+port)
	}
	if err != nil {
		// Without the right to open a low port nothing is known about it; the engine opens it, not this program.
		return errors.Is(err, os.ErrPermission)
	}
	_ = c.Close()
	return true
}

func localAddresses() map[netip.Addr]bool {
	mine := map[netip.Addr]bool{}
	addrs, _ := net.InterfaceAddrs()
	for _, a := range addrs {
		if p, err := netip.ParsePrefix(a.String()); err == nil {
			mine[p.Addr().Unmap()] = true
		}
	}
	return mine
}

// HomeAddress is this machine's address on its own network, as a first suggestion; empty when there is none.
func HomeAddress() string {
	// No packet leaves: connecting a UDP socket only makes the system choose the way out.
	c, err := net.Dial("udp4", "192.0.2.1:9")
	if err != nil {
		return ""
	}
	defer func() { _ = c.Close() }()
	ip := c.LocalAddr().(*net.UDPAddr).AddrPort().Addr()
	if ip.IsLoopback() {
		return ""
	}
	return ip.String()
}

// Recovery is what opens the server's data on another machine. It is every secret there is.
func (i *Installer) Recovery() ([]byte, error) {
	env, err := os.ReadFile(filepath.Join(i.Dir, envFile))
	if err != nil {
		return nil, err
	}
	rec := i.Status().Record
	if rec == nil {
		return nil, os.ErrNotExist
	}
	return fmt.Appendf(nil, "NeroNet recovery sheet for %s, %s\n\nKeep it apart from the server, where nobody else reads it. Without it the backups cannot be opened.\n\n%s",
		rec.URL(), time.Now().Format(time.DateOnly), env), nil
}
