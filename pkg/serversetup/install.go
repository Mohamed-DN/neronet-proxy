package serversetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/pkg/homenet"
)

// Account is the first person of the server. It is handed to the server and not kept.
type Account struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

var usernameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$`)

// What the server asks of the first account too (console/backend/scripts/first-setup.js).
const (
	minPassword = 12
	maxPassword = 72 // bytes: bcrypt reads no further
)

func (a Account) check() error {
	if !usernameRE.MatchString(a.Username) {
		return &Problem{Code: "bad_username"}
	}
	if len([]rune(a.Password)) < minPassword || len(a.Password) > maxPassword {
		return &Problem{Code: "bad_password"}
	}
	return nil
}

// Steps are what each task goes through, in order. The guide shows them as they pass.
var Steps = map[string][]string{
	"install": {"files", "download", "start", "account", "phones", "backup"},
	"restore": {"files", "download", "data", "start", "phones", "backup"},
	// Until "open" passes, the old server can start again as it was.
	"update":  {"copy", "files", "download", "compare", "stop", "carry", "start", "check", "switch", "open", "settle"},
	"copy":    {"copy"},
	"network": {"start"},
	"door":    {"start"},
	"exit":    {"start"},
	"signed":  {"start"},
	"strict":  {"download", "start"},
	// Until "stop" the old server runs; from "start" on the new one does.
	"takeover": {"files", "download", "compare", "stop", "carry", "start", "backup", "switch"},
	"settle":   {"settle"},
	"access":   {"start"},
}

// Status is what the guide shows.
type Status struct {
	Phase   string   `json:"phase"` // new, working, failed, ready
	Task    string   `json:"task,omitempty"`
	Step    string   `json:"step,omitempty"`
	Problem *Problem `json:"problem,omitempty"`
	Waiting *Problem `json:"waiting,omitempty"` // what a step that goes on has asked for and not got yet
	Note    *Problem `json:"note,omitempty"`    // what to know about a task that went well
	Log     string   `json:"log,omitempty"`     // what the engine said, when something failed
	URL     string   `json:"url,omitempty"`
	Record  *Record  `json:"server,omitempty"`
	Version string   `json:"version"`
	Update  bool     `json:"update"` // this program is newer than the server
	// GivenBack says that a takeover was cut in the middle and the old server runs again.
	GivenBack bool `json:"givenBack,omitempty"`
	// Closing says that access is to be closed, and that it is not certain yet that it is.
	Closing bool `json:"closing,omitempty"`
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
	more   []string // further Compose files, for a test
	queues queues
	wait   time.Duration // between two looks at the gateway; a test shortens it
	boot   starter
	podman bool   // found out before every task
	trying bool   // a takeover runs, and the new server must not start with the machine yet
	giveUp func() // ends a takeover or an update
	within string // the step to show, when others are parts of it
	on     string // the project that Compose commands are about, where it is not the one of the record
	saving sync.Mutex
	reshut bool // somebody closed all access while it was being opened
	visit  func(ctx context.Context, frontend container, s Settings) error
}

// Open reads what is in the folder.
func Open(dir, version string, img Images, engine Engine) (*Installer, error) {
	rec, err := loadRecord(dir)
	if err != nil {
		return nil, err
	}
	i := &Installer{Dir: dir, Version: version, Images: img, Engine: engine, queues: hostQueues, wait: 2 * time.Second, boot: systemd{}, visit: visitPages}
	i.status = Status{Phase: "new", Version: version, Record: rec}
	if rec != nil && rec.Ready {
		i.status.Phase, i.status.URL = "ready", rec.URL()
		i.status.Update = semver.Compare(version, rec.Version) > 0
		i.status.Closing = rec.Closed
		if version == rec.Version && rec.Next == nil {
			// The files and what is remembered are written one after the other, and the power can go in between.
			if err := writeCompose(dir, rec.Settings, img); err != nil {
				return nil, err
			}
		}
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
	i.busy, i.within = true, ""
	i.status.Phase, i.status.Task, i.status.Step, i.status.Problem, i.status.Waiting, i.status.Note, i.status.Log = "working", task, "", nil, nil, nil, ""
	i.status.GivenBack = false
	return nil
}

func (i *Installer) end(err error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.busy, i.status.Waiting = false, nil
	if err == nil {
		i.status.Phase, i.status.Step = "ready", ""
		if i.status.Record == nil {
			i.status.Phase = "new" // a takeover that was given up
		}
		return
	}
	i.status.Phase = "failed"
	var f *failure
	if errors.As(err, &f) {
		i.status.Log = shorten(hideSecrets(i.Dir, f.output)) // in this order: half a secret is not found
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

func (i *Installer) compose(ctx context.Context, s Settings, args ...string) (string, error) {
	return i.piped(ctx, s, Pipes{}, args...)
}

func (i *Installer) piped(ctx context.Context, s Settings, pipes Pipes, args ...string) (string, error) {
	files := append(composeFiles(s), i.more...)
	if i.trying {
		files = append(files, trial)
	}
	out, err := i.Engine.Named(i.project()).Compose(ctx, i.Dir, files, pipes, args...)
	if err != nil {
		return out, &failure{err: err, output: out}
	}
	return out, nil
}

var secretName = regexp.MustCompile(`(?i)passw|secret|token|key|credential`)

// hideSecrets takes the server's secrets out of what the page shows and people send on: the ones this program made, and
// whatever the owner added to .env under a name that says so.
func hideSecrets(dir, text string) string {
	have, err := readEnv(dir)
	if err != nil {
		return text
	}
	var hide []string
	for name, v := range have {
		made := slices.ContainsFunc(secrets, func(s secret) bool { return s.name == name })
		if v = strings.Trim(v, `'"`); made && v != "" || secretName.MatchString(name) && len(v) >= 8 {
			hide = append(hide, v)
		}
	}
	slices.SortFunc(hide, func(a, b string) int { return len(b) - len(a) }) // one can hold another
	for _, v := range hide {
		text = strings.ReplaceAll(text, v, "•••")
	}
	return text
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
	s, err := s.chosen()
	if err != nil {
		return err
	}
	s.Door, s.Waker, s.Strict, s.Signed = false, false, false, false // buttons for later
	if err := a.check(); err != nil {
		return err
	}
	if rec := i.Status().Record; rec != nil && rec.Ready {
		return &Problem{Code: "already_there"}
	}
	if err := i.alone(ctx); err != nil {
		return err
	}
	return i.run(ctx, "install", func(ctx context.Context) error { return i.install(ctx, s, a) })
}

// alone refuses when the engine already has a server that is not the one of this folder. Everything the server owns there
// goes by one name, so another folder would take over its data and could not open it, or delete it.
func (i *Installer) alone(ctx context.Context) error {
	if err := i.Engine.Check(ctx); err != nil {
		return err
	}
	there, folders, err := i.Engine.Holds(ctx)
	if err != nil || !there {
		return err
	}
	for _, folder := range folders {
		if sameFolder(folder, i.Dir) {
			continue
		}
		// A folder that cannot be read is another account's.
		if rec, err := loadRecord(folder); rec != nil || err != nil {
			return &Problem{Code: "server_elsewhere", Detail: folder}
		}
	}
	if i.Status().Record == nil {
		return &Problem{Code: "server_left"}
	}
	return nil
}

func sameFolder(a, b string) bool {
	x, errX := os.Stat(a)
	y, errY := os.Stat(b)
	return errX == nil && errY == nil && os.SameFile(x, y)
}

// run does a task in the background, one at a time. The task outlives the page that asked for it.
func (i *Installer) run(ctx context.Context, task string, do func(context.Context) error) error {
	if err := i.Engine.Check(ctx); err != nil {
		return err
	}
	if rec := i.Status().Record; rec != nil && task != "settle" && task != "back" {
		switch {
		case rec.Ready && semver.Compare(i.Version, rec.Version) < 0 && task != "access" && task != "copy":
			return &Problem{Code: "older_program", Detail: rec.Version} // it would bring its own old files
		case rec.Next != nil:
			return &Problem{Code: "old_unsettled"}
		case rec.Closed && task != "access" && task != "copy":
			return &Problem{Code: "access_closed"} // it would start the gateway again
		}
	}
	podman, err := i.Engine.Podman(ctx)
	if err != nil {
		return err
	}
	if err := i.begin(task); err != nil {
		return err
	}
	i.podman = podman
	go func() {
		ctx := context.WithoutCancel(ctx)
		err := do(ctx)
		if i.closed() { // whatever the task started, and also when it failed
			err = errors.Join(err, i.shutWays(ctx))
		}
		i.end(err)
	}()
	return nil
}

func (i *Installer) install(ctx context.Context, s Settings, a Account) error {
	begun := i.Status().Record != nil
	if err := i.prepare(ctx, s, nil); err != nil {
		return err
	}
	if begun {
		// Bringing a server here may have been cut in the middle. It would start closed (docker/backup/neronet-backup.sh).
		i.step("start")
		if _, err := i.compose(ctx, s, "--profile", "restore", "run", "--rm", "--no-deps", "--no-TTY", "--entrypoint", "sh", "backup-restore", "-c",
			"! grep -qx restoring /source/backend_data/closed 2>/dev/null || { echo 'A backup was being restored here and that did not end. Bring the server here again with the backup.' >&2; exit 1; }"); err != nil {
			return err
		}
	}
	if err := i.start(ctx, s); err != nil {
		return err
	}
	i.step("account")
	answer, err := i.firstSetup(ctx, s, map[string]any{"username": a.Username, "password": a.Password})
	if err != nil {
		return err
	}
	if answer.Account == "in_use" {
		// An installation that failed after somebody had already signed in: the account stays theirs, and whoever typed a
		// new password now must know that it is not the one.
		i.set(func(s *Status) { s.Note = &Problem{Code: "account_kept"} })
	}
	return i.finish(ctx, s)
}

// prepare writes the server's files and downloads what they name. The secrets are those given, then those there are,
// then new ones.
func (i *Installer) prepare(ctx context.Context, s Settings, given map[string]string) error {
	i.step("files")
	i.widenQueues()
	if err := os.MkdirAll(i.Dir, 0o700); err != nil {
		return err
	}
	if err := writeFiles(i.Dir, s, i.Images, i.restarts(given)); err != nil {
		return err
	}
	if err := i.remember(Record{Settings: s, Version: i.Version}); err != nil {
		return err
	}
	return i.download(ctx, s)
}

// widenQueues gives the tunnels' sockets their room. The server works without it, only fast transfers are slower: no
// reason to stop.
func (i *Installer) widenQueues() {
	if os.Geteuid() == 0 {
		_ = i.queues.raise()
	}
}

// finish opens the way for phones, turns the backups on and remembers that the server is complete.
func (i *Installer) finish(ctx context.Context, s Settings) error {
	i.step("phones")
	if err := i.nameGateway(ctx, s); err != nil {
		return err
	}
	if err := i.backups(ctx, s); err != nil {
		return err
	}
	if err := i.startsWithMachine(ctx); err != nil {
		return err
	}
	return i.remember(Record{Settings: s, Version: i.Version, Ready: true})
}

func (i *Installer) backups(ctx context.Context, s Settings) error {
	i.step("backup")
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	// Without what it depends on: the backend can be what has to be repaired.
	_, err := i.compose(ctx, s, "--profile", "backup", "up", "--detach", "--no-build", "--no-deps", "backup")
	return err
}

func (i *Installer) step(name string) {
	if i.within != "" {
		name = i.within
	}
	i.set(func(s *Status) { s.Step = name })
}

// whole shows one step from now on, whatever steps it is made of.
func (i *Installer) whole(name string) {
	i.within = name
	i.step(name)
}

func (i *Installer) remember(r Record) error {
	i.saving.Lock()
	defer i.saving.Unlock()
	if was := i.Status().Record; was != nil {
		if r.Old == nil {
			r.Old = was.Old
		}
		r.Project, r.Leaving, r.WentBack, r.Copies, r.Closed, r.Both = was.Project, was.Leaving, was.WentBack, was.Copies, was.Closed, was.Both
	}
	if err := r.save(i.Dir); err != nil {
		return err
	}
	i.set(func(s *Status) { s.Record, s.URL, s.Update = &r, r.URL(), false })
	return nil
}

func (i *Installer) download(ctx context.Context, s Settings) error {
	i.step("download")
	ctx, cancel := context.WithTimeout(ctx, time.Hour)
	defer cancel()
	_, err := i.compose(ctx, s, "--profile", "backup", "pull", "--quiet", "--policy", "missing")
	return err
}

// start brings the server up, with the gateway for phones.
func (i *Installer) start(ctx context.Context, s Settings, more ...string) error {
	i.step("start")
	up, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if s.Reach == Anywhere {
		watching := make(chan struct{})
		watch, stop := context.WithCancel(up)
		go func() { defer close(watching); i.watchCertificate(watch, s) }()
		defer func() { stop(); <-watching }()
	}
	args := []string{"up", "--detach", "--no-build", "--wait", "--wait-timeout", "600", "--remove-orphans"}
	out, err := i.up(up, s, args, more...)
	// A port that was free a moment ago: something that has just ended can hold it for a few seconds more.
	for range 2 {
		if err == nil || portTaken(out) == "" {
			break
		}
		select {
		case <-up.Done():
			return err
		case <-time.After(5 * i.wait):
		}
		out, err = i.up(up, s, args, more...)
	}
	if port := portTaken(out); err != nil && port != "" {
		return errors.Join(&Problem{Code: "port_taken", Detail: port}, err)
	}
	if err != nil && s.Reach == Anywhere {
		// The usual reason on a public server, and one that no log line says in words a person can use.
		if log, refused := i.certificateRefused(ctx, s); refused {
			return errors.Join(&Problem{Code: "no_certificate", Detail: s.Address}, &failure{err: err, output: log})
		}
	}
	return err
}

// up starts containers, of all services or of those named, after it has removed the ones that do not run. A container that
// could not start because its port was taken loses its network in Docker, and some versions of Compose (5.1.3) start it
// without one the next time: it runs, and nothing reaches it. Volumes and running containers stay.
func (i *Installer) up(ctx context.Context, s Settings, args []string, services ...string) (string, error) {
	if out, err := i.compose(ctx, s, append([]string{"rm", "--force"}, services...)...); err != nil {
		return out, err
	}
	return i.compose(ctx, s, append(args, services...)...)
}

// How Docker, older Dockers and Podman say that another program has a port.
var portTakenRE = regexp.MustCompile(`(?:host port(?: for)?|Bind for|listen (?:tcp|udp)4?) (?:\[[^\]]*\]|::|[^\s:]*):(\d+).* (?:address already in use|port is already allocated)`)

// portTaken is the port the engine could not open because another program has it, or nothing.
func portTaken(output string) string {
	if found := portTakenRE.FindStringSubmatch(output); found != nil {
		return found[1]
	}
	return ""
}

// certificateRefused tells whether an attempt at the certificate failed and none has worked since. A log without one
// says nothing: the server stopped for another reason, perhaps before it asked.
func (i *Installer) certificateRefused(ctx context.Context, s Settings) (string, bool) {
	log, err := i.compose(ctx, s, "logs", "--no-log-prefix", "--tail", "40", "acme")
	return log, err == nil && strings.LastIndex(log, "acme: this pass failed") > strings.LastIndex(log, "acme: published ")
}

// watchCertificate says what the start is waiting for. Attempts go on by themselves (docker/acme/acme-loop.sh): a name
// or a router that is put right meanwhile is enough.
func (i *Installer) watchCertificate(ctx context.Context, s Settings) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(2 * i.wait):
		}
		_, refused := i.certificateRefused(ctx, s)
		if ctx.Err() != nil {
			return
		}
		i.set(func(st *Status) {
			st.Waiting = nil
			if refused {
				st.Waiting = &Problem{Code: "waits_certificate", Detail: s.Address}
			}
		})
	}
}

type setupAnswer struct {
	Account string `json:"account"`
	Gateway string `json:"gateway"`
	Exit    string `json:"exit"`
	Ways    Ways   `json:"ways"`
	Signed  struct {
		Bundle  string   `json:"bundle"`
		Waiting []string `json:"waiting"`
	} `json:"signed"`
}

// firstSetup hands something to the server on standard input: nothing of it is in a file or a process list.
func (i *Installer) firstSetup(ctx context.Context, s Settings, what map[string]any) (*setupAnswer, error) {
	in, err := json.Marshal(what)
	if err != nil {
		return nil, err
	}
	out, err := i.piped(ctx, s, Pipes{In: bytes.NewReader(in)}, "exec", "--no-TTY", "backend", "node", "scripts/first-setup.js")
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

// gatewayID is the device that the server runs itself, as it says when it starts. Nothing yet when it has not started.
func (i *Installer) gatewayID(ctx context.Context, s Settings) (id, log string, err error) {
	log, err = i.compose(ctx, s, "logs", "--no-log-prefix", "gateway")
	if all := nodeIDRE.FindAllStringSubmatch(log, -1); len(all) > 0 {
		id = all[len(all)-1][1]
	}
	return id, log, err
}

// nameGateway tells the server which device phones connect through: the one it runs itself.
func (i *Installer) nameGateway(ctx context.Context, s Settings) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for {
		id, log, err := i.gatewayID(ctx, s)
		if err != nil {
			return err
		}
		if id != "" {
			answer, err := i.firstSetup(ctx, s, map[string]any{"gateway": map[string]string{
				"node_id": id, "endpoint": net.JoinHostPort(s.Address, "51820"),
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
			return &failure{err: errNoAnswer, output: log}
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
	s, err := s.chosen()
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
	} else if err := i.alone(ctx); err != nil {
		var p *Problem
		if !errors.As(err, &p) {
			return nil, err
		}
		// Nothing else matters until this is settled: the other server also holds the ports.
		return []Finding{{*p, true}}, nil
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
	// As root the installation raises them itself.
	if command := i.queues.command(); command != "" && os.Geteuid() != 0 {
		add(false, "small_queues", command)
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
func HomeAddress() string { return homenet.Address() }
