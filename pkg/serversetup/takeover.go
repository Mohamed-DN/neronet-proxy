package serversetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	proxy "github.com/sovereign/proxy/v4"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// A server that somebody started by hand from the repository is taken over by copying it (ADR 0076). Its containers and
// its data stay as they are, and until the last step they are what starts with the machine: whenever the power goes, one
// server comes back by itself, and it is a whole one.

// Kept is the reach of a server that was taken over: the ways into it are those it had.
const Kept Reach = "kept"

// Old is the server that was started by hand.
type Old struct {
	Project string `json:"project"`
	Folder  string `json:"folder"`
	// Switching is set just before the last step, when the new server is complete.
	Switching bool `json:"switching,omitempty"`
	// Stopping is set just before the first of its containers is stopped.
	Stopping bool `json:"stopping,omitempty"`
	// Units started it with the machine, where the engine is Podman.
	Units []string `json:"units,omitempty"`
	// Containers are as they were found, for putting them back.
	Containers []oldContainer `json:"containers,omitempty"`
}

type oldContainer struct {
	ID      string `json:"id"`
	Service string `json:"service"`
	Policy  string `json:"policy"`
	Running bool   `json:"running"`
}

// Found is an old server as the guide shows it.
type Found struct {
	Project string   `json:"project"`
	Folder  string   `json:"folder"`
	Site    string   `json:"site"`
	Problem *Problem `json:"problem,omitempty"` // why it cannot be taken over
}

const (
	mainFile = "docker-compose.yml"
	doorFile = "docker-compose.gateway-door.yml"
	wakeFile = "docker-compose.gateway-wake.yml"
	trial    = "docker-compose.trial.yml"
)

// keptFiles are what a server started by hand can have been started from, besides mainFile, and still be looked after
// here. The others need images that no release has, or certificates that somebody else renews. A file of the person's
// own goes along under a name that begins with ownPrefix.
var keptFiles = []string{
	"docker-compose.acme.yml", "docker-compose.proxy.yml", "docker-compose.gateway.yml", awgFile,
	wssFile, "docker-compose.downloads.yml",
}

const ownPrefix = "own-"

var ownRE = regexp.MustCompile(`^own-[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$`)

// inOrder is every service this program runs, those first that the others need.
var inOrder = []string{"postgres", "valkey", "backend", "frontend", "acme", "gateway", "wstunnel", "door", "waker", "backup"}

// needed are the services without which it is not a server of this kind, or not one that is running.
var needed = []string{"postgres", "valkey", "backend", "frontend", "gateway"}

// container is what this program reads of `docker inspect`.
type container struct {
	ID    string `json:"Id"`
	State struct {
		Running   bool
		StartedAt string
		Health    struct{ Status string }
	}
	Config struct {
		Env    []string
		Labels map[string]string
	}
	HostConfig struct {
		RestartPolicy struct{ Name string }
		PortBindings  map[string][]binding
	}
	Mounts []mount
}

type binding struct{ HostIP, HostPort string }

type mount struct {
	Type, Name, Source, Destination string
	RW                              bool
}

// sameNumber is what the container has published under the number it listens on, where the files leave the number open.
func (c container) sameNumber(kind string) []binding {
	var found []binding
	for target, bound := range c.HostConfig.PortBindings {
		if port, k, _ := strings.Cut(target, "/"); k == kind && len(bound) == 1 && bound[0].HostPort == port && port != "51820" {
			found = append(found, bound...)
		}
	}
	return found
}

func (c container) service() string { return c.Config.Labels["com.docker.compose.service"] }

func (c container) env() map[string]string { return parseEnv(strings.Join(c.Config.Env, "\n")) }

// engine runs one command of the container engine and returns only its answer.
func (i *Installer) engine(ctx context.Context, args ...string) (string, error) {
	var answer bytes.Buffer
	said, err := i.Engine.Run(ctx, Pipes{Out: &answer}, args...)
	if err != nil {
		return "", &failure{err: err, output: said}
	}
	return answer.String(), nil
}

// containers are those with a label, also stopped ones, without those of a single command.
func (i *Installer) containers(ctx context.Context, label string) ([]container, error) {
	ids, err := i.engine(ctx, "ps", "--all", "--quiet", "--no-trunc", "--filter", "label="+label)
	if err != nil || strings.TrimSpace(ids) == "" {
		return nil, err
	}
	return i.inspect(ctx, strings.Fields(ids)...)
}

func (i *Installer) inspect(ctx context.Context, ids ...string) ([]container, error) {
	out, err := i.engine(ctx, append([]string{"inspect", "--type", "container"}, ids...)...)
	if err != nil {
		return nil, err
	}
	var all []container
	if err := json.Unmarshal([]byte(out), &all); err != nil {
		return nil, fmt.Errorf("the container engine's answer cannot be read: %w", err)
	}
	return slices.DeleteFunc(all, func(c container) bool {
		return strings.EqualFold(c.Config.Labels["com.docker.compose.oneoff"], "true")
	}), nil
}

const projectLabel = "com.docker.compose.project"

// Old looks for servers that were started by hand on this machine.
func (i *Installer) Old(ctx context.Context) ([]Found, error) {
	if err := i.Engine.Check(ctx); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	backends, err := i.containers(ctx, "com.docker.compose.service=backend")
	if err != nil {
		return nil, err
	}
	found := []Found{}
	for _, b := range backends {
		// Another program's backend does not have this, nor does a server that this program looks after go through here.
		if b.env()["SOVEREIGN_CONTRACT_SCHEMA_DIR"] == "" && b.env()["SOVEREIGN_JWT_SECRET"] == "" {
			continue
		}
		folder := b.Config.Labels["com.docker.compose.project.working_dir"]
		if rec, err := loadRecord(folder); rec != nil || err != nil {
			continue
		}
		f := Found{Project: b.Config.Labels[projectLabel], Folder: folder}
		o, err := i.read(ctx, f.Project)
		var p *Problem
		switch {
		case errors.As(err, &p):
			f.Problem = p
		case err != nil:
			return nil, err
		default:
			f.Site = o.settings.URL()
		}
		found = append(found, f)
	}
	return found, nil
}

// oldServer is all that has to be known of the old server to run it from here.
type oldServer struct {
	Old
	settings   Settings
	env        map[string]string // for .env
	own        map[string]string // the person's own Compose files: the name here, and where they are
	containers map[string]container
}

// read finds out how the old server was started. Its containers say it best: settings can have come from .env, from the
// shell or from a script. A *Problem says why it cannot be taken over. Nothing is changed.
func (i *Installer) read(ctx context.Context, project string) (*oldServer, error) {
	all, err := i.containers(ctx, projectLabel+"="+project)
	if err != nil {
		return nil, err
	}
	o := &oldServer{Old: Old{Project: project}, containers: map[string]container{}, own: map[string]string{}}
	var others []string
	for _, c := range all {
		if c.State.Running {
			o.containers[c.service()] = c
			if !slices.Contains(inOrder, c.service()) {
				others = append(others, c.service())
			}
		}
		o.Containers = append(o.Containers, oldContainer{c.ID, c.service(), c.HostConfig.RestartPolicy.Name, c.State.Running})
	}
	slices.SortStableFunc(o.Containers, func(a, b oldContainer) int {
		return slices.Index(inOrder, a.Service) - slices.Index(inOrder, b.Service)
	})
	for _, name := range needed {
		if _, ok := o.containers[name]; !ok {
			return nil, &Problem{Code: "old_not_running", Detail: name}
		}
	}
	if len(others) > 0 {
		slices.Sort(others)
		return nil, &Problem{Code: "old_has_more", Detail: strings.Join(others, ", ")}
	}
	labels := o.containers["backend"].Config.Labels
	o.Folder = labels["com.docker.compose.project.working_dir"]
	o.settings = Settings{Reach: Kept}
	for _, path := range strings.Split(labels["com.docker.compose.project.config_files"], ",") {
		// The name as either system writes it: the engine can run elsewhere than this program.
		switch name := path[strings.LastIndexAny(path, `/\`)+1:]; {
		case name == mainFile:
		case name == doorFile:
			o.settings.Door = true
		case name == wakeFile:
		case slices.Contains(keptFiles, name):
			o.settings.Kept = append(o.settings.Kept, name)
		case !ownRE.MatchString(ownPrefix + name):
			return nil, &Problem{Code: "old_own_files", Detail: name}
		default:
			o.own[ownPrefix+name] = path
			o.settings.Kept = append(o.settings.Kept, ownPrefix+name)
		}
	}
	origin, _, _ := strings.Cut(o.containers["backend"].env()["CORS_ORIGIN"], ",")
	if u, err := url.Parse(origin); err == nil && u.Scheme == "https" {
		o.settings.Address = u.Host
	}
	if o.settings, err = o.settings.Clean(); err != nil {
		return nil, &Problem{Code: "old_no_https", Detail: origin}
	}
	if err := o.readSettings(); err != nil {
		return nil, err
	}
	o.settings.Waker = o.env[lanSetting] != ""
	podman, err := i.Engine.Podman(ctx)
	if err != nil {
		return nil, err
	}
	if podman {
		if !i.boot.Here(ctx) {
			return nil, &Problem{Code: "old_no_systemd"}
		}
		if i.boot.Restarts(ctx) {
			return nil, &Problem{Code: "old_podman_restart"}
		}
		if o.Units, err = i.boot.Others(ctx, project, o.Folder); err != nil {
			return nil, err
		}
	}
	return o, nil
}

var (
	// One setting that is the whole value: `- NAME=${SETTING:-default}` or `NAME: ${SETTING}`.
	passedRE = regexp.MustCompile(`(?m)^\s+(?:- )?([A-Z][A-Z0-9_]*)(?:=|: )\$\{([A-Z][A-Z0-9_]*)(:?[-?]([^}]*))?\}$`)
	plainRE  = regexp.MustCompile(`^[A-Za-z0-9_./:,@%+=~*-]*$`)
	mountRE  = regexp.MustCompile(`(?m)^\s+- "?\$\{([A-Z][A-Z0-9_]*)[^}]*\}:(/[^:"\s]+)(?::\w+)?"?$`)
	portRE   = regexp.MustCompile(`"(?:\$\{([A-Z_]+):-[^}]*\}|[0-9.]+):\$\{([A-Z_]+)[^}]*\}:([^/"]+)(?:/(\w+))?"`)
)

// notKept are settings that say how the old server was built and started, which is done here in another way.
var notKept = regexp.MustCompile(`^(COMPOSE_.*|NERONET_(NODE|BACKUP|XRAY)_IMAGE|NERONET_EXTRA_COMPOSE_FILE|NERONET_CONTROL_PLANE_CA_FILE|NERONET_ACME_DIRECTORY_CA_FILE|NERONET_WSS_TLS_.*)$`)

// readSettings makes the .env of the new server: the old one's, with what the containers were really given.
func (o *oldServer) readSettings() error {
	b, err := os.ReadFile(filepath.Join(o.Folder, envFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return &Problem{Code: "old_unreadable", Detail: o.Folder}
	}
	o.env = parseEnv(string(b))
	for name := range o.env {
		if notKept.MatchString(name) {
			delete(o.env, name)
		}
	}
	put := func(name, value, other string) error {
		if value == other || strings.Trim(o.env[name], `'"`) == value || notKept.MatchString(name) {
			return nil
		}
		if !plainRE.MatchString(value) {
			if strings.ContainsAny(value, "'\r\n") {
				return &Problem{Code: "old_odd_setting", Detail: name}
			}
			value = "'" + value + "'"
		}
		o.env[name] = value
		return nil
	}
	for _, name := range append([]string{mainFile}, o.composeFiles()...) {
		text, err := proxy.ServerFiles.ReadFile(name)
		if from := o.own[name]; from != "" {
			if text, err = os.ReadFile(from); err != nil {
				return &Problem{Code: "old_unreadable", Detail: from}
			}
		}
		if err != nil {
			return err
		}
		for _, m := range mountRE.FindAllStringSubmatch(string(text), -1) {
			for _, c := range o.containers {
				for _, at := range c.Mounts {
					if at.Type == "bind" && at.Destination == m[2] {
						if err := put(m[1], at.Source, ""); err != nil {
							return err
						}
					}
				}
			}
		}
		for _, m := range passedRE.FindAllStringSubmatch(string(text), -1) {
			for _, service := range inOrder {
				if value, ok := o.containers[service].env()[m[1]]; ok {
					if err := put(m[2], value, m[4]); err != nil {
						return err
					}
					break
				}
			}
		}
		for _, m := range portRE.FindAllStringSubmatch(string(text), -1) {
			target, kind := m[3], m[4]
			if kind == "" {
				kind = "tcp"
			}
			for _, c := range o.containers {
				bound := c.HostConfig.PortBindings[target+"/"+kind]
				if strings.HasPrefix(target, "$") {
					bound = c.sameNumber(kind)
				}
				if len(bound) != 1 {
					continue
				}
				ip := bound[0].HostIP
				if ip == "" {
					ip = "0.0.0.0"
				}
				if m[1] != "" {
					err = put(m[1], ip, "")
				}
				if err := errors.Join(err, put(m[2], bound[0].HostPort, "")); err != nil {
					return err
				}
			}
		}
	}
	// Certificates and keys stay where they are: a second copy of a key is one more to lose, and whoever renews them
	// goes on doing it there.
	o.settings.Secrets = map[string]string{}
	for _, c := range o.containers {
		for _, m := range c.Mounts {
			name, ok := strings.CutPrefix(m.Destination, "/run/secrets/")
			if !ok || m.Type != "bind" {
				continue
			}
			if _, err := os.Stat(m.Source); err != nil {
				return &Problem{Code: "old_unreadable", Detail: m.Source}
			}
			// The path as it was given: certbot renews by turning a link to a new file.
			o.settings.Secrets[name] = m.Source
		}
	}
	for _, name := range []string{"console_tls_cert", "console_tls_key", "control_plane_ca"} {
		if o.settings.Secrets[name] == "" {
			return &Problem{Code: "old_own_files", Detail: name}
		}
	}
	return nil
}

func (o *oldServer) composeFiles() []string {
	files := slices.Clone(o.settings.Kept)
	if o.settings.Door {
		files = append(files, doorFile)
	}
	return files
}

// TakeOver makes a server that was started by hand one that this program looks after, and returns at once; Status
// follows it. When it fails, the old server runs again as before.
func (i *Installer) TakeOver(ctx context.Context, project string) error {
	if rec := i.Status().Record; rec != nil {
		switch {
		case rec.Ready:
			return &Problem{Code: "already_there"}
		case rec.Old == nil:
			return &Problem{Code: "install_begun"}
		default:
			return &Problem{Code: "old_unsettled"} // Settle comes first
		}
	}
	if err := i.alone(ctx); err != nil {
		return err
	}
	o, err := i.read(ctx, project)
	if err != nil {
		return err
	}
	return i.run(ctx, "takeover", func(ctx context.Context) error {
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		i.set(func(*Status) { i.giveUp = cancel })
		err := i.takeOver(ctx, o)
		if err == nil {
			return nil
		}
		if errors.Is(err, errOpened) {
			return errors.Join(&Problem{Code: "old_unsettled"}, err) // people may have changed something: Settle goes on
		}
		if e := i.giveBack(context.WithoutCancel(ctx), o.Old); e != nil {
			return errors.Join(notBack(o.Folder, e), err)
		}
		return err
	})
}

// Abandon ends a takeover or an update that is going on and can still go back, and returns when the old server runs again.
func (i *Installer) Abandon() {
	i.mu.Lock()
	giveUp, taking := i.giveUp, i.busy && (i.status.Task == "takeover" || i.status.Task == "update")
	i.mu.Unlock()
	if !taking || giveUp == nil {
		return
	}
	giveUp()
	for i.Status().Phase == "working" {
		time.Sleep(50 * time.Millisecond)
	}
}

func (i *Installer) takeOver(ctx context.Context, o *oldServer) error {
	s := o.settings
	i.step("files")
	i.widenQueues()
	if err := os.MkdirAll(i.Dir, 0o700); err != nil {
		return err
	}
	if err := i.remember(Record{Settings: s, Version: i.Version, Old: &o.Old}); err != nil {
		return err
	}
	for name, from := range o.own {
		text, err := os.ReadFile(from)
		if err != nil {
			return err
		}
		if err := durable.Write(filepath.Join(i.Dir, name), text, 0o600); err != nil {
			return err
		}
	}
	if err := writeFiles(i.Dir, s, i.Images, i.restarts(o.env)); err != nil {
		return err
	}
	if err := i.try(s); err != nil {
		return err
	}
	defer func() { i.trying = false }()
	if err := i.download(ctx, s); err != nil {
		return err
	}

	i.step("compare")
	pairs, err := i.compare(ctx, o)
	if err != nil {
		return err
	}

	i.step("stop")
	if err := i.stopOld(ctx, o.Old); err != nil {
		return err
	}
	i.step("carry")
	if err := i.carry(ctx, pairs); err != nil {
		return err
	}
	// Until the old server cannot come back, the new one answers only its own gateway: whatever somebody did in it would be
	// lost on the way back (console/backend/services/Closed.js).
	if _, err := i.helper(ctx, "echo trial > /data/closed; sync", i.project()+"_backend_data:/data"); err != nil {
		return err
	}
	if err := i.start(ctx, s); err != nil {
		return err
	}
	if err := i.gatewayUp(ctx, s); err != nil {
		return err
	}
	if err := i.backups(ctx, s); err != nil {
		return err
	}

	i.step("switch")
	// From here on it is not given up halfway.
	return i.switchOver(context.WithoutCancel(ctx), Record{Settings: s, Version: i.Version, Old: &o.Old})
}

// try writes what keeps the new server from starting with the machine until the last step. Podman does not start it
// anyway, and older ones cannot change that rule of a container that is there.
func (i *Installer) try(s Settings) error {
	i.trying = !i.podman
	text := []byte(trialFor(s))
	if i.podman {
		text = nil // the file is also the mark that containers of this takeover may be there
	}
	return durable.Write(filepath.Join(i.Dir, trial), text, 0o600)
}

// trialFor keeps every container of the new server from starting by itself.
func trialFor(s Settings) string {
	var b strings.Builder
	b.WriteString("# Written by neronet-server while it takes over a server.\nservices:\n")
	for _, name := range servicesOf(s) {
		fmt.Fprintf(&b, "  %s:\n    restart: \"no\"\n", name)
	}
	return b.String()
}

func servicesOf(s Settings) []string {
	has := map[string]bool{
		"acme": slices.Contains(s.Kept, "docker-compose.acme.yml"), "wstunnel": s.Strict || slices.Contains(s.Kept, wssFile),
		"door": s.Door, "waker": s.Waker,
	}
	return slices.DeleteFunc(slices.Clone(inOrder), func(name string) bool { there, asked := has[name]; return asked && !there })
}

// pair is a volume of the old server and the one of the new server that takes its content.
type pair struct{ from, to string }

// made again by the programs that use them: they hold sockets.
var notCarried = []string{"/run/neronet-wake", "/var/lib/neronet-door"}

// compare makes the containers of the new server, without starting them, and finds what would be lost or would not fit.
// The old server still runs.
func (i *Installer) compare(ctx context.Context, o *oldServer) ([]pair, error) {
	if _, err := i.compose(ctx, o.settings, "--profile", "backup", "create", "--no-build"); err != nil {
		return nil, err
	}
	ids, err := i.mine(ctx, o.settings)
	if err != nil {
		return nil, err
	}
	made, err := i.inspect(ctx, ids...)
	if err != nil {
		return nil, err
	}
	next := map[string]container{}
	for _, c := range made {
		next[c.service()] = c
	}
	var pairs []pair
	differ := map[string]bool{}
	places := dataPlaces()
	for _, service := range inOrder {
		was, ok := o.containers[service]
		if !ok {
			continue
		}
		is, ok := next[service]
		if !ok {
			return nil, &Problem{Code: "old_has_more", Detail: service}
		}
		if a, b := published(was), published(is); !slices.Equal(a, b) {
			return nil, &Problem{Code: "old_other_ports", Detail: service + ": " + strings.Join(a, " ") + " / " + strings.Join(b, " ")}
		}
		if at := dataInAFolder(was, places); at != "" {
			return nil, &Problem{Code: "old_own_files", Detail: service + ": " + at}
		}
		for _, m := range was.Mounts {
			if m.Type == "bind" && !slices.ContainsFunc(is.Mounts, func(n mount) bool {
				return n.Type == "bind" && n.Destination == m.Destination && (n.Source == m.Source || sameFile(n.Source, m.Source))
			}) {
				// Somebody changed a file by hand, and here the change would be lost.
				return nil, &Problem{Code: "old_own_files", Detail: service + ": " + m.Destination}
			}
			if m.Type != "volume" || slices.Contains(notCarried, m.Destination) {
				continue
			}
			at := slices.IndexFunc(is.Mounts, func(n mount) bool {
				return n.Type == "volume" && n.Destination == m.Destination
			})
			if at < 0 || is.Mounts[at].Name == m.Name {
				return nil, &Problem{Code: "old_own_files", Detail: service + ": " + m.Destination}
			}
			if p := (pair{m.Name, is.Mounts[at].Name}); !slices.Contains(pairs, p) {
				pairs = append(pairs, p)
			}
		}
		now := is.env()
		for name, value := range was.env() {
			if (strings.HasPrefix(name, "SOVEREIGN_") || strings.HasPrefix(name, "NERONET_") || name == "CORS_ORIGIN") && now[name] != value {
				differ[name] = true
			}
		}
	}
	if len(differ) > 0 {
		// Between two versions this is common and harmless; the names alone help whoever looks for a lost setting.
		var names []string
		for name := range differ {
			names = append(names, name)
		}
		slices.Sort(names)
		log.Printf("Settings that are not the same in the new server: %s", strings.Join(names, ", "))
	}
	if name, err := i.elsewhere(ctx, pairs); err != nil || name != "" {
		return nil, errors.Join(&Problem{Code: "old_own_files", Detail: name}, err)
	}
	if err := i.notNewer(ctx, o.containers["postgres"].ID); err != nil {
		return nil, err
	}
	return pairs, i.room(ctx, pairs)
}

// elsewhere is a volume of the pairs that is not the engine's own: a folder, a disk or a network place that somebody gave
// it. The volume of the new server would get the same place, and copying one into the other would delete the data.
func (i *Installer) elsewhere(ctx context.Context, pairs []pair) (string, error) {
	args := []string{"volume", "inspect"}
	for _, p := range pairs {
		args = append(args, p.from, p.to)
	}
	if len(pairs) == 0 {
		return "", nil
	}
	out, err := i.engine(ctx, args...)
	if err != nil {
		return "", err
	}
	var all []struct {
		Name, Driver string
		Options      map[string]string
	}
	if err := json.Unmarshal([]byte(out), &all); err != nil || len(all) != 2*len(pairs) {
		return "", errors.Join(errNoAnswer, err)
	}
	for _, v := range all {
		if v.Driver != "local" || len(v.Options) > 0 {
			return v.Name, nil
		}
	}
	return "", nil
}

var (
	serviceRE = regexp.MustCompile(`^  ([a-z][a-z0-9-]*):`)
	placeRE   = regexp.MustCompile(`^      - [a-z][a-z0-9_-]*:(/[^:\s]+)`)
)

var holders = []string{"postgres", "valkey", "backend"}

// dataPlaces are the paths where the files of this program put a volume, for each service.
func dataPlaces() map[string][]string {
	places := map[string][]string{}
	for _, name := range append([]string{mainFile, doorFile, wakeFile}, keptFiles...) {
		text, err := proxy.ServerFiles.ReadFile(name)
		if err != nil {
			panic(err) // it is part of this program
		}
		service := ""
		for line := range strings.Lines(string(text)) {
			if m := serviceRE.FindStringSubmatch(line); m != nil {
				service = m[1]
			} else if m := placeRE.FindStringSubmatch(line); m != nil {
				places[service] = append(places[service], m[1])
			}
		}
	}
	return places
}

// dataInAFolder is where a container keeps data in a folder of the machine and not in a volume. The two servers would have
// that folder in common, and the new one would change the only data there is.
//
// A database can also have been told to keep its data somewhere else (PGDATA). So the three that hold the data write to no
// other place that somebody gave them. A volume without a name is one that the image asks for.
func dataInAFolder(c container, places map[string][]string) string {
	for _, m := range c.Mounts {
		if m.RW && slices.Contains(holders, c.service()) && !slices.Contains(places[c.service()], m.Destination) &&
			(m.Type == "bind" || m.Type == "volume" && !idRE.MatchString(m.Name)) {
			return m.Destination
		}
		if m.Type == "bind" && m.RW && slices.ContainsFunc(places[c.service()], func(at string) bool {
			return m.Destination == at || strings.HasPrefix(m.Destination, at+"/") || strings.HasPrefix(at, strings.TrimSuffix(m.Destination, "/")+"/")
		}) {
			return m.Destination
		}
	}
	return ""
}

var idRE = regexp.MustCompile(`\b[0-9a-f]{64}\b`)

// published are the ports of the machine that a container has.
func published(c container) []string {
	var all []string
	for target, bound := range c.HostConfig.PortBindings {
		_, kind, _ := strings.Cut(target, "/")
		for _, b := range bound {
			if b.HostIP == "" {
				b.HostIP = "0.0.0.0"
			}
			all = append(all, b.HostIP+":"+b.HostPort+"/"+kind)
		}
	}
	slices.Sort(all)
	return all
}

// notNewer refuses a database that a newer server has written: this one would not know what is in it.
func (i *Installer) notNewer(ctx context.Context, postgres string) error {
	done, err := i.engine(ctx, "exec", postgres, "psql", "-U", "neronet", "-d", "neronet_db", "-Atc", "SELECT name FROM _migrations")
	if err != nil {
		return err
	}
	known, err := i.engine(ctx, "run", "--rm", "--network", "none", "--pids-limit", "100", "--entrypoint", "ls", i.Images.Backend, "db/migrations")
	if err != nil {
		return err
	}
	have := strings.Fields(known)
	for _, name := range strings.Fields(done) {
		if !slices.Contains(have, name) {
			return &Problem{Code: "old_is_newer", Detail: name}
		}
	}
	return nil
}

// helper runs a few shell commands on volumes, the old ones read-only. The files belong to several users, whose
// ownership the copy keeps.
// Ending it ends only the command, not the container, which goes on and holds the volumes. The label is for finding it.
func (i *Installer) helper(ctx context.Context, script string, mounts ...string) (string, error) {
	// Without a number of processes, Podman 4 takes the docker command to mean none at all.
	args := []string{"run", "--rm", "--label", helping + "=" + i.Engine.Project(), "--network", "none", "--pids-limit", "100", "--read-only", "--user", "0:0", "--security-opt", "no-new-privileges:true",
		"--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER"}
	for _, m := range mounts {
		args = append(args, "--volume", m)
	}
	return i.engine(ctx, append(args, "--entrypoint", "sh", i.Images.Backup, "-ec", script)...)
}

// room finds out whether the disk has space for the copy. Something is left over for the server to live on.
func (i *Installer) room(ctx context.Context, pairs []pair) error {
	var mounts []string
	for n, p := range pairs {
		mounts = append(mounts, fmt.Sprintf("%s:/old/%d:ro", p.from, n))
	}
	out, err := i.helper(ctx, `du -sk /old | cut -f1; df -Pk /old/0 | tail -n 1 | awk '{print $4}'`, mounts...)
	if err != nil {
		return err
	}
	said := strings.Fields(out)
	if len(said) != 2 {
		return errNoAnswer
	}
	used, errU := strconv.ParseInt(said[0], 10, 64)
	free, errF := strconv.ParseInt(said[1], 10, 64)
	if err := errors.Join(errU, errF); err != nil {
		return err
	}
	if wanted := used + used/10 + 512<<10; free < wanted {
		return &Problem{Code: "no_room", Detail: fmt.Sprintf("%.1f GB", float64(wanted)/(1<<20))}
	}
	return nil
}

func sameFile(a, b string) bool { return sameFolder(a, b) }

func running(all []oldContainer) []string {
	var ids []string
	for _, c := range all {
		if c.Running {
			ids = append(ids, c.ID)
		}
	}
	return ids
}

// stopOld stops the old server so that it starts again with the machine. Those that need the others stop first.
func (i *Installer) stopOld(ctx context.Context, o Old) error {
	if err := i.oldStarts(ctx, o); err != nil {
		return err
	}
	rec := *i.Status().Record
	o.Stopping = true
	rec.Old = &o
	if err := i.remember(rec); err != nil {
		return err
	}
	ids := running(o.Containers)
	slices.Reverse(ids)
	for _, id := range ids {
		if _, err := i.engine(ctx, "stop", "--time", "60", id); err != nil {
			return err
		}
	}
	return i.oldIsOff(ctx, o)
}

// oldIsOff makes sure that the two servers never run together: people's devices would be told two different things by
// two gateways with one identity.
func (i *Installer) oldIsOff(ctx context.Context, o Old) error {
	now, err := i.containers(ctx, projectLabel+"="+o.Project)
	if err != nil {
		return err
	}
	for _, c := range now {
		if c.State.Running {
			return &Problem{Code: "old_came_back", Detail: c.service()}
		}
	}
	return nil
}

// oldStarts makes the old server the one that starts with the machine, also when it was stopped by hand. In Docker
// "always" does that, "unless-stopped" does not. With Podman our unit does it, and those of the person rest.
func (i *Installer) oldStarts(ctx context.Context, o Old) error {
	if !i.podman {
		return i.policy(ctx, "always", running(o.Containers)...)
	}
	if err := i.boot.Set(ctx, i.unit(), o.Project); err != nil {
		return err
	}
	return i.boot.Switch(ctx, false, o.Units...)
}

// oldAsItWas puts back what started the old server with the machine.
func (i *Installer) oldAsItWas(ctx context.Context, o Old) error {
	if i.podman {
		if err := i.boot.Switch(ctx, true, o.Units...); err != nil {
			return err
		}
		return i.boot.Remove(ctx, i.unit())
	}
	for _, c := range o.Containers {
		policy := c.Policy
		if policy == "" {
			policy = "no"
		}
		if err := i.policy(ctx, policy, c.ID); err != nil {
			return err
		}
	}
	return nil
}

func (i *Installer) policy(ctx context.Context, name string, ids ...string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := i.engine(ctx, append([]string{"update", "--restart=" + name}, ids...)...)
	return err
}

// unit is the name of what starts the server with the machine where the engine is Podman.
func (i *Installer) unit() string { return i.Engine.Project() + ".service" }

// startsWithMachine makes sure that the server comes back after the power was gone. Docker does it by itself.
func (i *Installer) startsWithMachine(ctx context.Context) error {
	if !i.podman {
		return nil
	}
	if !i.boot.Here(ctx) {
		log.Print("There is no systemd to start the server with this computer: open this program again after a restart, or start the containers yourself.")
		return nil
	}
	return i.boot.Set(ctx, i.unit(), i.project())
}

// copyScript looks once more that it does not have one folder twice before it deletes anything.
const copyScript = `[ "$(stat -c %d:%i /old)" != "$(stat -c %d:%i /new)" ] || { echo "These two are one folder." >&2; exit 1; }
find /new -mindepth 1 -delete; cp -a /old/. /new/; diff -r /old /new; sync`

// carry copies the data, compares every byte, and waits until it is on the disk.
func (i *Installer) carry(ctx context.Context, pairs []pair) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Hour)
	defer cancel()
	for _, p := range pairs {
		if _, err := i.helper(ctx, copyScript, p.from+":/old:ro", p.to+":/new"); err != nil {
			return err
		}
	}
	return nil
}

// gatewayUp waits until the gateway has reported to the new server.
func (i *Installer) gatewayUp(ctx context.Context, s Settings) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for {
		out, err := i.compose(ctx, s, "logs", "--no-log-prefix", "gateway")
		if err != nil {
			return err
		}
		if nodeIDRE.MatchString(out) {
			return nil
		}
		select {
		case <-ctx.Done():
			return &failure{err: errNoAnswer, output: out}
		case <-time.After(i.wait):
		}
	}
}

// switchOver makes the new server the one that starts with the machine. With Podman that is one file replaced. Docker has
// to be told container by container, and there the order matters: both starting together would take each other's ports.
// In between, for the moment between two commands, neither starts by itself, and Settle finishes it.
func (i *Installer) switchOver(ctx context.Context, rec Record) error {
	if err := i.oldIsOff(ctx, *rec.Old); err != nil {
		return err
	}
	old := *rec.Old
	old.Switching = true
	rec.Old = &old
	if err := i.remember(rec); err != nil {
		return err
	}
	next, err := i.mine(ctx, rec.Settings)
	if err != nil {
		return err
	}
	if !i.podman {
		var all []string
		for _, c := range old.Containers {
			all = append(all, c.ID)
		}
		if err := i.policy(ctx, "no", all...); err != nil {
			return err
		}
	}
	return i.settleNew(ctx, rec, next)
}

// mine are the containers of the new server.
func (i *Installer) mine(ctx context.Context, s Settings) ([]string, error) {
	out, err := i.compose(ctx, s, "--profile", "backup", "ps", "--all", "--quiet", "--no-trunc")
	return idRE.FindAllString(out, -1), err
}

// errOpened says that a fault came when the new server had opened to everybody, or may have.
var errOpened = errors.New("the new server may be open")

// settleNew makes the new server the one that starts with the machine, and then opens it. After a cut in between its gateway
// works, and people can sign in when the guide has been opened again: that is better than changes that get lost.
func (i *Installer) settleNew(ctx context.Context, rec Record, containers []string) error {
	if i.podman {
		if err := i.startsWithMachine(ctx); err != nil {
			return err
		}
	} else if err := i.policy(ctx, restartAlways, containers...); err != nil {
		return err
	}
	data := i.project() + "_backend_data"
	if _, err := i.helper(ctx, "[ ! -e /data/closed ] || { echo checked > /data/.closed; sync; mv /data/.closed /data/closed; sync; }", data+":/data"); err != nil {
		return errors.Join(errOpened, err)
	}
	rec.Ready = true
	rec.Old = &Old{Project: rec.Old.Project, Folder: rec.Old.Folder, Units: rec.Old.Units}
	if err := i.remember(rec); err != nil {
		return errors.Join(errOpened, err)
	}
	_ = os.Remove(filepath.Join(i.Dir, trial))
	// The backend looks every half second. Whoever clicks on the address now should find it open.
	if _, err := i.helper(ctx, "for n in $(seq 20); do [ -e /data/closed ] || exit 0; sleep 1; done; echo 'It has not opened yet.' >&2; exit 1", data+":/data:ro"); err != nil {
		log.Printf("The new server takes longer to open: %v", err)
	}
	return nil
}

// giveBack takes the new server away, which holds nothing but copies, and starts the old one as it was.
func (i *Installer) giveBack(ctx context.Context, o Old) error {
	was := i.Status().Step
	defer i.step(was) // where it stopped is what the guide shows
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if err := i.oldStarts(ctx, o); err != nil {
		return err
	}
	if err := i.removeLabelled(ctx, helping+"="+i.Engine.Project()); err != nil {
		return err
	}
	made, stopped := false, false
	if rec := i.Status().Record; rec != nil {
		stopped = rec.Old != nil && rec.Old.Stopping
		if _, err := os.Stat(filepath.Join(i.Dir, trial)); err == nil {
			made = true
			if err := i.takeAway(ctx, i.project()); err != nil {
				return err
			}
		}
	}
	if made { // they can have filled the disk, and then the old database does not start
		short, cancel := context.WithTimeout(ctx, time.Minute)
		_ = i.removeOwnVolumes(short, i.project())
		cancel()
	}
	if err := i.startOld(ctx, o.Containers, untilRunning, stopped); err != nil {
		return err
	}
	if err := i.oldAsItWas(ctx, o); err != nil {
		return err
	}
	if made {
		// The old server runs again, whatever becomes of the copies.
		if err := errors.Join(i.takeAway(ctx, i.project()), i.removeOwnVolumes(ctx, i.project())); err != nil {
			return errors.Join(&Problem{Code: "copies_left"}, err)
		}
	}
	if err := os.Remove(filepath.Join(i.Dir, recordFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	_ = os.Remove(filepath.Join(i.Dir, trial))
	i.set(func(s *Status) { s.Record, s.URL = nil, "" })
	return nil
}

// notBack is for the page: only the copies are left, or the old server does not run.
func notBack(folder string, err error) error {
	var p *Problem
	if errors.As(err, &p) && p.Code == "copies_left" {
		return err
	}
	return errors.Join(&Problem{Code: "old_not_back", Detail: folder}, err)
}

// removeOwnVolumes deletes the volumes that were made for this project, and none that it only uses. Not "down --volumes":
// before version 5, Compose also deletes a volume of the old server that has a name of its own in the person's file, as soon
// as no container is there that holds it, such as that of the backups.
func (i *Installer) removeOwnVolumes(ctx context.Context, project string) error {
	out, err := i.engine(ctx, "volume", "ls", "--quiet", "--filter", "label="+projectLabel+"="+project)
	if err != nil {
		return err
	}
	names := strings.Fields(out)
	if len(names) == 0 {
		return nil
	}
	_, err = i.engine(ctx, append([]string{"volume", "rm"}, names...)...)
	return err
}

// Unsettled says whether a takeover or an update was cut in the middle, by the power or by whoever closed the program.
func (i *Installer) Unsettled() bool {
	rec := i.Status().Record
	return rec != nil && (!rec.Ready && rec.Old != nil || rec.Next != nil || rec.Leaving != nil || rec.Copies != "")
}

// Settle brings a takeover or an update that was cut to one of its two ends: the old server as it was, or, when only the
// last steps were missing, the new one.
func (i *Installer) Settle(ctx context.Context) error {
	if !i.Unsettled() {
		if !i.closed() {
			i.mu.Lock()
			rec, busy := i.status.Record, i.busy
			i.mu.Unlock()
			if rec != nil && rec.Ready && !busy {
				if err := i.waysBack(ctx); err != nil {
					log.Printf("Nobody could look whether the ways for the devices start with this computer: %v", err)
				}
				if err := i.closedByCut(ctx, rec.Settings); err != nil {
					log.Printf("Nobody could look whether the ways for the devices are there: %v", err)
				}
			}
			return nil
		}
		// A cut can have come between the word and the deed.
		return i.run(ctx, "settle", func(context.Context) error { i.step("settle"); return nil })
	}
	rec := *i.Status().Record
	err := i.run(ctx, "settle", func(ctx context.Context) error {
		i.whole("settle")
		if rec.Ready {
			return i.settleUpdate(ctx)
		}
		done, err := i.switched(ctx, *rec.Old)
		if err != nil {
			return err
		}
		if !done {
			if err := i.giveBack(ctx, *rec.Old); err != nil {
				return notBack(rec.Old.Folder, err)
			}
			i.set(func(s *Status) { s.GivenBack = true })
			return nil
		}
		i.trying = !i.podman
		defer func() { i.trying = false }()
		if err := i.start(ctx, rec.Settings); err != nil {
			return err
		}
		if err := i.backups(ctx, rec.Settings); err != nil {
			return err
		}
		next, err := i.mine(ctx, rec.Settings)
		if err != nil {
			return err
		}
		return i.settleNew(ctx, rec, next)
	})
	if err != nil {
		i.set(func(s *Status) {
			s.Phase, s.Task, s.Step = "failed", "settle", "settle"
			if !errors.As(err, &s.Problem) {
				s.Problem = &Problem{Code: "failed_settle", Detail: err.Error()}
			}
		})
	}
	return err
}

// switched says whether every container of the old server had been told not to start any more. Before that, the old
// server may have started with the machine and be in use.
func (i *Installer) switched(ctx context.Context, o Old) (bool, error) {
	if !o.Switching {
		return false, nil
	}
	if i.podman {
		project, err := i.boot.Project(i.unit())
		return project == i.Engine.Project(), err
	}
	var ids []string
	for _, c := range o.Containers {
		ids = append(ids, c.ID)
	}
	now, err := i.inspect(ctx, ids...)
	if err != nil {
		return false, err
	}
	for _, c := range now {
		if p := c.HostConfig.RestartPolicy.Name; c.State.Running || (p != "no" && p != "") {
			return false, nil
		}
	}
	return true, nil
}
