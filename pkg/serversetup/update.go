package serversetup

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// An update that goes back by itself (ADR 0078). The new version runs as a second Compose project on a copy of the data,
// closed to everybody until it has been checked, and the old server is what starts with the machine. Going back is
// starting the old containers again: nothing was written to their data. Once the new version is open there is no way back
// but the backup, because somebody may have changed something in it.

// Next is an update that is going on.
type Next struct {
	Project  string   `json:"project"`
	Version  string   `json:"version"`
	Settings Settings `json:"settings"`
	// Containers are the old server's, as they were found, and Started is when its backend last did: whether somebody can
	// have used it since it was stopped.
	Containers []oldContainer `json:"containers,omitempty"`
	Started    string         `json:"started,omitempty"`
	// ID is written into the copy as well, so that nothing else is ever taken for it.
	ID string `json:"id,omitempty"`
	// Passed says that the checks have passed: from here on it goes forward, if nobody has used the old server.
	Passed bool `json:"passed,omitempty"`
	// Broken says that the old backend did not come up before the update either: nobody waits for it on the way back.
	Broken bool `json:"broken,omitempty"`
	// Back says that the owner gave up a version that had opened. What people did in it is kept for a week.
	Back bool `json:"back,omitempty"`
}

// WentBack is an update that did not work, for the page.
type WentBack struct {
	Version string    `json:"version"`
	Step    string    `json:"step"`
	Code    string    `json:"code"`
	At      time.Time `json:"at"`
}

// Leaving is what is still there of the server before an update.
type Leaving struct {
	Project string    `json:"project"`
	Volumes []string  `json:"volumes"`
	Until   time.Time `json:"until"` // then they are emptied, also when nobody opens the guide
	// Used says that the old server ran once more after the new version had opened. Then a backup does not delete its data.
	Used bool `json:"used,omitempty"`
	// Newer says that it is not the old server but a newer version that the owner gave up after it had opened.
	Newer bool `json:"newer,omitempty"`
}

const (
	beforeDir = "before" // the Compose files of the version that an update started from
	secondly  = "-2"     // the name of every other project
	// awayAtMost is how long the pages may be away until the new version has passed its checks. Then it goes back.
	awayAtMost = 45 * time.Minute
	keepFor    = 7 * 24 * time.Hour
	forgetting = "com.darknero.neronet.forget"
	helping    = "com.darknero.neronet.helper"
	doorKeys   = "door-certificates"
)

var (
	// The volumes the new version changes, and so gets a copy of. What it only adds to or reads, the two servers have in
	// common: the gateway's identity, the keys of the door, the certificates and the backups are never copied.
	copiedVolumes = []string{"postgres_data", "valkey_data", "backend_data"}
	// Only sockets are in these, between containers of one project.
	socketVolumes = []string{"door-gateway", "wake-gateway"}
	// core is what the checks need. The others speak to devices or write to what the two servers have in common.
	core = []string{"postgres", "valkey", "backend", "frontend"}
	// ways carry the devices. The old ones go on, with the policy they have, until the new version is open.
	ways = []string{"gateway", "wstunnel", "door", "waker"}
)

// project is the name of the containers that Compose commands are about.
func (i *Installer) project() string {
	i.mu.Lock()
	defer i.mu.Unlock()
	switch {
	case i.on != "":
		return i.on
	case i.status.Record != nil && i.status.Record.Project != "":
		return i.status.Record.Project
	}
	return i.Engine.Project()
}

func (i *Installer) turnTo(project string) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.on = project
}

// Update brings the server to the version of this program. A backup is made first, and without it nothing changes. Data that
// somebody was told is kept until a day is deleted before that day only when they say so, with forget.
func (i *Installer) Update(ctx context.Context, forget bool) error {
	rec := i.Status().Record
	switch {
	case rec == nil || !rec.Ready:
		return &Problem{Code: "no_server"}
	case semver.Compare(i.Version, rec.Version) <= 0:
		return &Problem{Code: "not_newer"}
	case rec.Leaving != nil && rec.Leaving.Used && !forget && time.Now().Before(rec.Leaving.Until):
		return &Problem{Code: "old_data_waits", Detail: rec.Leaving.Until.Format(time.DateOnly)}
	}
	return i.run(ctx, "update", func(ctx context.Context) error {
		stoppable, cancel := context.WithCancel(ctx)
		defer cancel()
		i.set(func(*Status) { i.giveUp = cancel })
		i.step("copy")
		broken, err := i.wakeOld(stoppable, *rec)
		if err != nil {
			return err
		}
		if err := i.backupNow(stoppable, rec.Settings); err != nil {
			return err
		}
		// The names of the copies must be free.
		if err := errors.Join(i.tidy(stoppable, true), i.clear(stoppable)); err != nil {
			return err
		}
		if err := i.tryNext(stoppable, *rec, broken); err != nil {
			return i.goBack(ctx, err)
		}
		return i.handOver(ctx)
	})
}

// wakeOld starts what does not run of the server that is to be updated. A backend that does not come up is no reason to stay
// on its version: the next one can be what repairs it. It answers whether that is so.
func (i *Installer) wakeOld(ctx context.Context, rec Record) (broken bool, err error) {
	was, err := i.containers(ctx, projectLabel+"="+i.project())
	if err != nil {
		return false, err
	}
	off := func(names ...string) []string {
		return slices.DeleteFunc(slices.Clone(names), func(name string) bool {
			return slices.ContainsFunc(was, func(c container) bool { return c.service() == name && c.State.Running })
		})
	}
	up := func(names []string) error {
		if len(names) == 0 {
			return nil
		}
		_, err := i.compose(ctx, rec.Settings, append([]string{"--profile", "backup", "up", "--detach", "--no-build", "--no-deps"}, names...)...)
		return err
	}
	server, in := off(append(slices.Clone(core), "backup")...), off(waysOf(rec.Settings)...)
	if len(server)+len(in) > 0 {
		if err := up(server); err != nil {
			return false, err
		}
		// A way in that cannot start, because its port is taken, is no reason to stay on this version.
		if !i.closed() {
			if err := up(in); err != nil {
				log.Printf("A way in of the old server does not start: %v", err)
			}
		}
		// Somebody may have closed all access while they started, and the backup and the copy take long.
		if i.closed() {
			if err := i.shutWays(ctx); err != nil {
				return false, err
			}
		}
		if was, err = i.containers(ctx, projectLabel+"="+i.project()); err != nil {
			return false, err
		}
	}
	for _, name := range []string{"postgres", "valkey", "backend"} {
		at := slices.IndexFunc(was, func(c container) bool { return c.service() == name })
		if at < 0 {
			return false, &Problem{Code: "old_not_running", Detail: name}
		}
		switch err := i.healthy(ctx, was[at].ID, 3); {
		case err == nil:
		case ctx.Err() != nil:
			return false, ctx.Err()
		case name == "backend":
			broken = true
		default:
			return false, errors.Join(&Problem{Code: "old_not_running", Detail: name}, err)
		}
	}
	return broken, nil
}

// tryNext is an update up to the moment when the new version has passed its checks. Whatever goes wrong until then, the
// old server only has to be started again.
func (i *Installer) tryNext(ctx context.Context, rec Record, broken bool) error {
	i.step("files")
	i.widenQueues()
	was, err := i.containers(ctx, projectLabel+"="+i.project())
	if err != nil {
		return err
	}
	if i.podman && i.boot.Restarts(ctx) {
		return &Problem{Code: "old_podman_restart"}
	}
	base := i.Engine.Project()
	next := &Next{Project: base + secondly, Version: i.Version, Settings: rec.Settings, ID: rand.Text(), Broken: broken}
	if i.project() != base {
		next.Project = base
	}
	there, err := i.containers(ctx, projectLabel+"="+next.Project)
	if err != nil {
		return err
	}
	for _, c := range there {
		if at := c.Config.Labels["com.docker.compose.project.working_dir"]; at != "" && !sameFolder(at, i.Dir) {
			return &Problem{Code: "name_in_use", Detail: next.Project}
		}
	}
	// A record from before `both` was kept has another project's name after an update: the first name is its own too.
	if !rec.Both && rec.Project == "" {
		// Its data alone can be there, without a container that says whose it is. What this server left itself comes later.
		volumes, err := i.engine(ctx, "volume", "ls", "--quiet")
		if err != nil {
			return err
		}
		for _, key := range copiedVolumes {
			if slices.Contains(strings.Fields(volumes), next.Project+"_"+key) {
				return &Problem{Code: "name_in_use", Detail: next.Project}
			}
		}
	}
	next.Settings.Waker = i.HomeNetwork().Open != "" // a server from before it existed gets it now
	old := map[string]container{}
	for _, c := range was {
		if broken && c.service() == "backend" {
			c.State.Running = true // the engine starts it again and again, and this can be the moment in between
		}
		old[c.service()] = c
		next.Containers = append(next.Containers, oldContainer{c.ID, c.service(), c.HostConfig.RestartPolicy.Name, c.State.Running})
	}
	slices.SortStableFunc(next.Containers, func(a, b oldContainer) int {
		return slices.Index(inOrder, a.Service) - slices.Index(inOrder, b.Service)
	})
	for _, name := range core {
		if !old[name].State.Running {
			return &Problem{Code: "old_not_running", Detail: name}
		}
	}
	names, err := i.volumeNames(ctx, rec.Settings)
	if err != nil {
		return err
	}
	if next.Settings.Volumes, err = i.common(ctx, names, was, rec.Settings); err != nil {
		return err
	}
	if err := i.change(func(r *Record) { r.Next, r.WentBack, r.Both = next, nil, true }); err != nil {
		return err
	}
	if err := i.keepBefore(rec.Settings); err != nil {
		return err
	}
	if err := writeFiles(i.Dir, next.Settings, i.Images, i.restarts(nil)); err != nil {
		return err
	}
	i.turnTo(next.Project)
	if err := i.try(next.Settings); err != nil {
		return err
	}
	if err := i.download(ctx, next.Settings); err != nil {
		return err
	}

	i.step("compare")
	pairs, err := i.fits(ctx, old, names, next)
	if err != nil {
		return err
	}
	if err := i.notNewer(ctx, old["postgres"].ID); err != nil {
		return err
	}
	if err := i.room(ctx, pairs); err != nil {
		return err
	}

	ctx, cancel := context.WithTimeout(ctx, awayAtMost)
	defer cancel()
	i.step("stop")
	i.sayStopping(ctx, old["backend"], broken)
	counted, err := i.stopForUpdate(ctx, old, next.Containers)
	if err != nil {
		return err
	}

	i.step("carry")
	if err := i.carry(ctx, pairs); err != nil {
		return err
	}
	data := next.Project + "_backend_data"
	if _, err := i.helper(ctx, "echo "+next.ID+" > /data/update; echo closed > /data/closed; sync", data+":/data"); err != nil {
		return err
	}
	if err := i.start(ctx, next.Settings, core...); err != nil {
		return err
	}

	i.step("check")
	if err := i.check(ctx, next, counted); err != nil {
		return err
	}
	return i.change(func(r *Record) { r.Next.Passed = true })
}

// change changes what is remembered. The page can do it while an update runs.
func (i *Installer) change(how func(*Record)) error {
	i.saving.Lock()
	defer i.saving.Unlock()
	rec := *i.Status().Record
	if rec.Next != nil {
		next := *rec.Next
		rec.Next = &next
	}
	how(&rec)
	if err := rec.save(i.Dir); err != nil {
		return err
	}
	i.set(func(s *Status) {
		s.Record, s.URL, s.Update = &rec, rec.URL(), rec.Ready && semver.Compare(i.Version, rec.Version) > 0
	})
	return nil
}

// volumeNames are the names in the engine of the volumes in the Compose files.
func (i *Installer) volumeNames(ctx context.Context, s Settings) (map[string]string, error) {
	// The answer has the secrets in it: it is read here and kept nowhere.
	var said strings.Builder
	if _, err := i.piped(ctx, s, Pipes{Out: &said}, "--profile", "backup", "config", "--format", "json"); err != nil {
		return nil, err
	}
	var config struct {
		Volumes map[string]struct{ Name string }
	}
	if err := json.Unmarshal([]byte(said.String()), &config); err != nil {
		return nil, errors.New("the Compose files cannot be read")
	}
	names := map[string]string{}
	for key, v := range config.Volumes {
		names[key] = v.Name
	}
	return names, nil
}

// common are the volumes that the new version goes on using. A volume that no file names is one this program does not
// know what to do with.
func (i *Installer) common(ctx context.Context, names map[string]string, was []container, s Settings) (map[string]string, error) {
	all := map[string]string{}
	maps.Copy(all, s.Volumes)
	// The door is off now and then. Its keys wait for it.
	there, err := i.engine(ctx, "volume", "ls", "--quiet")
	if err != nil {
		return nil, err
	}
	if name := i.project() + "_" + doorKeys; all[doorKeys] == "" && slices.Contains(strings.Fields(there), name) {
		all[doorKeys] = name
	}
	// Also of a service that is not there just now, such as the gateway of a server whose access was closed.
	for key, name := range names {
		if slices.Contains(strings.Fields(there), name) && !slices.Contains(copiedVolumes, key) && !slices.Contains(socketVolumes, key) {
			all[key] = name
		}
	}
	for _, c := range was {
		for _, m := range c.Mounts {
			if m.Type != "volume" || idRE.MatchString(m.Name) { // those without a name hold nothing that is kept
				continue
			}
			if !slices.Contains(slices.Collect(maps.Values(names)), m.Name) {
				return nil, &Problem{Code: "update_no_fit", Detail: c.service() + ": " + m.Destination}
			}
		}
	}
	return all, nil
}

// keepBefore puts the Compose files of the running version aside. Its containers do not need them, the next thing that
// somebody does with that version would.
func (i *Installer) keepBefore(s Settings) error {
	dir := filepath.Join(i.Dir, beforeDir)
	if err := errors.Join(os.RemoveAll(dir), os.RemoveAll(dir+".new"), os.Mkdir(dir+".new", 0o700)); err != nil {
		return err
	}
	for _, name := range composeFiles(s) {
		text, err := os.ReadFile(filepath.Join(i.Dir, name))
		if err != nil {
			return err
		}
		if err := durable.Write(filepath.Join(dir+".new", name), text, 0o600); err != nil {
			return err
		}
	}
	return durable.Rename(dir+".new", dir)
}

func (i *Installer) putBackFiles() error {
	files, err := os.ReadDir(filepath.Join(i.Dir, beforeDir))
	if errors.Is(err, os.ErrNotExist) {
		return nil // none was replaced yet
	}
	if err != nil {
		return err
	}
	for _, f := range files {
		text, err := os.ReadFile(filepath.Join(i.Dir, beforeDir, f.Name()))
		if err != nil {
			return err
		}
		if err := durable.Write(filepath.Join(i.Dir, f.Name()), text, 0o600); err != nil {
			return err
		}
	}
	return nil
}

// fits makes the containers of the new version, without starting them, and makes sure that each finds the data and the
// ports of the one before. The old server still runs.
func (i *Installer) fits(ctx context.Context, old map[string]container, names map[string]string, next *Next) ([]pair, error) {
	if _, err := i.compose(ctx, next.Settings, "--profile", "backup", "create", "--no-build"); err != nil {
		return nil, err
	}
	ids, err := i.mine(ctx, next.Settings)
	if err != nil {
		return nil, err
	}
	made, err := i.inspect(ctx, ids...)
	if err != nil {
		return nil, err
	}
	var pairs []pair
	for _, key := range copiedVolumes {
		pairs = append(pairs, pair{names[key], next.Project + "_" + key})
	}
	takes := map[string]string{}
	for _, p := range pairs {
		takes[p.from] = p.to
	}
	for _, name := range next.Settings.Volumes {
		takes[name] = name
	}
	places := dataPlaces()
	for service, was := range old {
		if at := dataInAFolder(was, places); at != "" {
			return nil, &Problem{Code: "update_own_place", Detail: service + ": " + at}
		}
		at := slices.IndexFunc(made, func(c container) bool { return c.service() == service })
		if at < 0 {
			return nil, &Problem{Code: "update_no_fit", Detail: service}
		}
		is := made[at]
		for _, m := range was.Mounts {
			if to, ok := takes[m.Name]; m.Type == "volume" && ok && !slices.ContainsFunc(is.Mounts, func(n mount) bool {
				return n.Type == "volume" && n.Destination == m.Destination && n.Name == to
			}) {
				return nil, &Problem{Code: "update_no_fit", Detail: service + ": " + m.Destination}
			}
		}
		has := published(is)
		for _, port := range published(was) {
			if !slices.Contains(has, port) {
				return nil, &Problem{Code: "update_no_fit", Detail: service + ": " + port}
			}
		}
	}
	if name, err := i.elsewhere(ctx, pairs); err != nil || name != "" {
		return nil, errors.Join(&Problem{Code: "update_own_place", Detail: name}, err)
	}
	return pairs, nil
}

// sayStopping lets the device that watches this server from elsewhere know (ADR 0085): an update is no power cut, and nobody has
// to be woken for it. A server from before it existed cannot, and at worst an alert says that the server does not answer.
func (i *Installer) sayStopping(ctx context.Context, backend container, broken bool) {
	if broken {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	_, _ = i.engine(ctx, "exec", backend.ID, "node", "scripts/planned-stop.js")
}

// stopForUpdate stops the old server but for what carries the devices, and leaves it the one that starts with the machine.
// It answers with what there is in the database, read when nobody could change it any more.
func (i *Installer) stopForUpdate(ctx context.Context, old map[string]container, all []oldContainer) (string, error) {
	var stops []string
	for _, c := range all {
		if c.Running && !slices.Contains(ways, c.Service) {
			stops = append(stops, c.ID)
		}
	}
	slices.Reverse(stops) // those that need the others first
	if !i.podman {
		// "unless-stopped" would not start again what is stopped here.
		if err := i.policy(ctx, "always", stops...); err != nil {
			return "", err
		}
	}
	backend := old["backend"].ID
	now, err := i.inspect(ctx, backend)
	if err != nil {
		return "", err
	}
	if len(now) != 1 {
		return "", errNoAnswer
	}
	if err := i.change(func(r *Record) { r.Next.Started = now[0].State.StartedAt }); err != nil {
		return "", err
	}
	stop := func(ids ...string) error {
		_, err := i.engine(ctx, append([]string{"stop", "--time", "60"}, ids...)...)
		return err
	}
	if err := stop(backend); err != nil {
		return "", err
	}
	if i.Status().Record.Next.Broken { // it may have started once more meanwhile, and answered nobody
		if now, err = i.inspect(ctx, backend); err != nil {
			return "", err
		}
		if len(now) != 1 {
			return "", errNoAnswer
		}
		if err := i.change(func(r *Record) { r.Next.Started = now[0].State.StartedAt }); err != nil {
			return "", err
		}
	}
	counted, err := i.count(ctx, old["postgres"].ID)
	if err != nil {
		return "", err
	}
	// All together, and the backend with them: if the engine began again in between, it runs once more. That it did is
	// found before the switch, by the moment it started.
	return counted, stop(append([]string{backend}, slices.DeleteFunc(stops, func(id string) bool { return id == backend })...)...)
}

// counts is what an update must not change: how many there are of what matters, who is kept out, who is in charge, and
// where the audit trail ends. Numbers and one hash, never a name.
const counts = `SELECT concat_ws(' ',
 (SELECT count(*) FROM users), (SELECT count(*) FROM users WHERE status <> 'active'), (SELECT count(*) FROM users WHERE totp_enabled),
 (SELECT count(*) FROM users WHERE role = 'super-admin'), (SELECT count(*) FROM memberships WHERE role = 'owner'), (SELECT count(*) FROM memberships),
 (SELECT count(*) FROM organizations), (SELECT count(*) FROM nodes), (SELECT count(*) FROM nodes WHERE admission_hold IS NOT NULL),
 (SELECT count(*) FROM nodes WHERE is_quarantined), (SELECT count(*) FROM revoked_keys), (SELECT count(*) FROM acl_rules),
 (SELECT count(*) FROM acl_rules WHERE enabled), (SELECT count(*) FROM services), (SELECT count(*) FROM service_grants), (SELECT count(*) FROM preauth_keys),
 (SELECT sequence_num || ':' || entry_hash FROM audit_events ORDER BY sequence_num DESC NULLS LAST LIMIT 1))`

func (i *Installer) count(ctx context.Context, postgres string) (string, error) {
	out, err := i.engine(ctx, "exec", postgres, "psql", "-U", "neronet", "-d", "neronet_db", "-Atc", counts)
	return strings.TrimSpace(out), err
}

// check decides whether the new version may open. It runs on the copy and answers nobody yet.
func (i *Installer) check(ctx context.Context, next *Next, counted string) error {
	ids, err := i.mine(ctx, next.Settings)
	if err != nil {
		return err
	}
	made, err := i.inspect(ctx, ids...)
	if err != nil {
		return err
	}
	is := map[string]container{}
	for _, c := range made {
		is[c.service()] = c
	}
	if err := i.migrated(ctx, is["backend"].ID); err != nil {
		return err
	}
	now, err := i.count(ctx, is["postgres"].ID)
	if err != nil {
		return err
	}
	if now != counted {
		return &Problem{Code: "update_lost"}
	}
	out, err := i.engine(ctx, "exec", is["backend"].ID, "node", "scripts/check-update.js", "all")
	if err != nil {
		return errors.Join(&Problem{Code: "update_check"}, err)
	}
	if !strings.Contains(out, "NERONET-CHECK {") {
		return errNoAnswer
	}
	if err := i.visit(ctx, is["frontend"], next.Settings); err != nil {
		return errors.Join(&Problem{Code: "update_pages"}, err)
	}
	// One that ends after a while must not be the one that opens.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(30 * i.wait):
	}
	later, err := i.inspect(ctx, is["backend"].ID)
	if err != nil {
		return err
	}
	if len(later) != 1 || !later[0].State.Running || later[0].State.StartedAt != is["backend"].State.StartedAt {
		return &Problem{Code: "update_ended"}
	}
	return nil
}

// migrated waits until the new version has brought its database up to date. With a long history on a small computer that
// can take many minutes, and only the time for the whole update ends it. One that cannot even say that it works is given up.
func (i *Installer) migrated(ctx context.Context, backend string) error {
	started, starts, silent := "", 0, 0
	for {
		now, err := i.inspect(ctx, backend)
		if err != nil {
			return err
		}
		if len(now) != 1 || !now[0].State.Running {
			return &Problem{Code: "update_ended"}
		}
		if at := now[0].State.StartedAt; at != started {
			if started, starts = at, starts+1; starts > 3 {
				return &Problem{Code: "update_ended"}
			}
		}
		// While it starts anew there is nothing to ask, so an error is no answer yet.
		out, err := i.engine(ctx, "exec", backend, "node", "scripts/check-update.js", "migrated")
		if strings.Contains(out, "NERONET-CHECK {") {
			return nil
		}
		if silent++; strings.Contains(out, "NERONET-WAIT") {
			silent = 0
		}
		if silent > 60 {
			return errors.Join(&Problem{Code: "update_check"}, err)
		}
		select {
		case <-ctx.Done():
			return errors.Join(&Problem{Code: "update_check"}, ctx.Err())
		case <-time.After(i.wait):
		}
	}
}

// visitPages opens the new version's pages the way a browser does, on the port of the machine. The certificate is the
// server's own affair; that it can be read shows in the answer.
func visitPages(ctx context.Context, frontend container, s Settings) error {
	for target, bound := range frontend.HostConfig.PortBindings {
		if target != "8443/tcp" || len(bound) == 0 {
			continue
		}
		ip := bound[0].HostIP
		if a := net.ParseIP(ip); ip == "" || a.IsUnspecified() {
			ip = "127.0.0.1"
		}
		at := net.JoinHostPort(ip, bound[0].HostPort)
		client := http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "tcp", at)
			},
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // nothing is sent, and it is this machine
		}}
		for path, want := range map[string]int{"/": http.StatusOK, "/api/health": http.StatusServiceUnavailable} {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.URL()+path, nil)
			if err != nil {
				return err
			}
			res, err := client.Do(req)
			if err != nil {
				return err
			}
			body, _ := io.ReadAll(io.LimitReader(res.Body, 64<<10))
			_ = res.Body.Close()
			if res.StatusCode != want || (path != "/" && !strings.Contains(string(body), "updating")) {
				return fmt.Errorf("%s%s answers %d", s.URL(), path, res.StatusCode)
			}
		}
	}
	return nil
}

// unused says whether nobody can have changed anything in the old server since it was stopped: its backend is the only way,
// and an engine that starts again would have started it. One that is gone, because somebody cleaned up, did not run.
func (i *Installer) unused(ctx context.Context, next *Next) (bool, error) {
	now, err := i.containers(ctx, projectLabel+"="+i.before(i.Status().Record))
	if err != nil {
		return false, err
	}
	for _, c := range now {
		if c.service() == "backend" && (c.State.Running || c.State.StartedAt != next.Started) {
			return false, nil
		}
	}
	return true, nil
}

// What became of the copy that an update made.
const (
	copyClosed  = "closed"  // the new version has not acted yet: there is a way back
	copyOpened  = "opened"  // it has, and somebody may have used it: only the owner can give it up
	copyLost    = "lost"    // it has not acted, and it is not whole any more
	copyUnknown = "unknown" // what is there is not known to be the copy, or not all of one that people have used
)

func (i *Installer) copyState(ctx context.Context, next *Next) (string, error) {
	there, err := i.engine(ctx, "volume", "ls", "--quiet")
	if err != nil {
		return "", err
	}
	missing := slices.DeleteFunc(slices.Clone(copiedVolumes), func(key string) bool {
		return slices.Contains(strings.Fields(there), next.Project+"_"+key)
	})
	switch {
	case len(missing) == len(copiedVolumes):
		return copyLost, nil
	case slices.Contains(missing, "backend_data"):
		return copyUnknown, nil // and naming it to the engine would make a new one
	}
	said, err := i.helper(ctx, `if [ "$(cat /data/update)" != "`+next.ID+`" ]; then echo unknown; elif [ -e /data/closed ]; then echo closed; else echo opened; fi`,
		next.Project+"_backend_data:/data:ro")
	if err != nil {
		return "", err
	}
	switch said = strings.TrimSpace(said); {
	case said == copyClosed && len(missing) > 0:
		return copyLost, nil
	case said == copyOpened && len(missing) > 0:
		return copyUnknown, nil // people have used it: what is left of it is theirs
	case said == copyClosed, said == copyOpened, said == copyUnknown:
		return said, nil
	}
	return "", errNoAnswer
}

// retreat goes back, if it is certain that the new version has not acted. An engine that began again may have opened it since
// somebody last looked, so it is stopped first and looked at then.
func (i *Installer) retreat(ctx context.Context, next *Next, why error) error {
	if opened, err := i.hasOpened(ctx, next); err != nil || opened {
		return i.openFailed(errors.Join(err, why))
	}
	return i.goBack(ctx, why)
}

// handOver makes the new version the server. Every part of it can be done again after a cut.
//
// Docker has to be told container by container what starts with the machine, and there the order counts: the old backend is
// the first that does not any more, the new one the last that does. So never two of them start, and never one without what
// it needs. In between, for half a dozen commands, none starts by itself. With Podman it is one file.
func (i *Installer) handOver(ctx context.Context) error {
	i.step("switch")
	next := i.Status().Record.Next
	if semver.Compare(i.Version, next.Version) < 0 {
		return &Problem{Code: "older_program", Detail: next.Version}
	}
	i.turnTo(next.Project)
	defer i.turnTo("")
	i.trying = !i.podman
	defer func() { i.trying = false }()
	state, err := i.copyState(ctx, next)
	if err != nil {
		return i.openFailed(err)
	}
	if state == copyUnknown {
		return &Problem{Code: "update_unknown"}
	}
	made, err := i.madeFor(ctx, next, state == copyOpened)
	if err != nil {
		return i.openFailed(err)
	}
	if state == copyLost || made == nil {
		return i.retreat(ctx, next, &Problem{Code: "update_lost"})
	}
	// The containers of the new version may have been made after somebody closed all access, the gateway with them.
	if i.closed() {
		if err := i.shutWays(ctx); err != nil {
			return i.openFailed(err)
		}
	}
	starts := func(name string, ids ...string) error {
		if i.podman {
			return nil
		}
		for _, id := range ids {
			if err := i.policy(ctx, name, id); err != nil {
				return err
			}
		}
		return nil
	}
	is := func(services ...string) (ids []string) {
		for _, service := range services {
			for _, c := range made {
				if c.service() == service {
					ids = append(ids, c.ID)
				}
			}
		}
		return ids
	}
	old, err := i.left(ctx, next)
	if err != nil {
		return i.openFailed(err)
	}
	was := func(services ...string) (ids []string) {
		for _, service := range services {
			for _, c := range old {
				if c.Service == service {
					ids = append(ids, c.ID)
				}
			}
		}
		return ids
	}
	// "always" until it has come up: a cut in the middle of a restart can look as if somebody had stopped it by hand.
	if err := starts("always", is("postgres", "valkey")...); err != nil {
		return i.openFailed(err)
	}
	if err := starts("no", was("backend", "frontend")...); err != nil {
		return i.openFailed(err)
	}
	// From here on only a person can start the old backend. If something did before, somebody may have changed something
	// there, and going forward would lose it. Unless the new version has been open: then that is where people are.
	still, err := i.unused(ctx, next)
	if err != nil {
		return i.openFailed(err)
	}
	if state == copyClosed {
		if !still {
			code := "old_came_back"
			if i.within == "settle" {
				code = "update_cut" // the machine began again before the switch, and what started the old server was that
			}
			return i.retreat(ctx, next, &Problem{Code: code, Detail: "backend"})
		}
		// The mark is written now and not before: with it the new version opens at its next start, whoever starts it.
		if _, err := i.helper(ctx, "[ ! -e /data/closed ] || { echo checked > /data/.closed; sync; mv /data/.closed /data/closed; sync; }",
			next.Project+"_backend_data:/data"); err != nil {
			return i.openFailed(err)
		}
	}
	if err := starts("always", is("frontend", "backend")...); err != nil {
		return i.openFailed(err)
	}
	if i.podman {
		if err := i.startsWithMachine(ctx); err != nil {
			return i.openFailed(err)
		}
	}
	var others []string
	for _, c := range old {
		if c.Running && !slices.Contains(ways, c.Service) {
			others = append(others, c.ID)
		}
	}
	if err := starts("no", others...); err != nil {
		return i.openFailed(err)
	}
	if len(others) > 0 {
		now, err := i.inspect(ctx, others...)
		if err != nil {
			return i.openFailed(err)
		}
		for _, c := range now {
			if c.State.Running { // after a cut some of them do, and hold the ports
				if _, err := i.engine(ctx, "stop", "--time", "60", c.ID); err != nil {
					return i.openFailed(err)
				}
			}
		}
	}
	if err := i.wake(ctx, made); err != nil {
		opened, e := i.hasOpened(ctx, next)
		if e == nil && !opened {
			return i.goBack(ctx, errors.Join(&Problem{Code: "update_ended"}, err))
		}
		if e != nil || semver.Compare(i.Version, next.Version) <= 0 {
			return i.openFailed(errors.Join(err, e))
		}
		if err := i.repair(ctx, next); err != nil {
			return i.openFailed(err)
		}
	}
	// Nothing of the old server is given up for data that is not the copy.
	if state, err = i.copyState(ctx, next); err != nil || state != copyOpened {
		return i.openFailed(errors.Join(fmt.Errorf("the data of the new version is %q", state), err))
	}
	return i.openFailed(i.open(ctx, next, !still))
}

// left are the containers of the old server that are still there. Somebody who cleans up the engine deletes the stopped ones.
func (i *Installer) left(ctx context.Context, next *Next) ([]oldContainer, error) {
	now, err := i.containers(ctx, projectLabel+"="+i.before(i.Status().Record))
	return slices.DeleteFunc(slices.Clone(next.Containers), func(c oldContainer) bool {
		return !slices.ContainsFunc(now, func(n container) bool { return n.ID == c.ID })
	}), err
}

// madeFor are the containers of the new version, or none when some of those it needs are gone. again makes them anew: their
// data is there, and people have used it.
func (i *Installer) madeFor(ctx context.Context, next *Next, again bool) ([]container, error) {
	for {
		made, err := i.containers(ctx, projectLabel+"="+next.Project)
		if err != nil {
			return nil, err
		}
		if !slices.ContainsFunc(core, func(name string) bool {
			return !slices.ContainsFunc(made, func(c container) bool { return c.service() == name })
		}) {
			return made, nil
		}
		if !again {
			return nil, nil
		}
		again = false
		if _, err := i.compose(ctx, next.Settings, append([]string{"create", "--no-build"}, core...)...); err != nil {
			return nil, err
		}
	}
}

// wake starts the new version again, open this time, and waits until it answers.
func (i *Installer) wake(ctx context.Context, made []container) error {
	if i.within == "" {
		i.whole("open")
	}
	for _, service := range core {
		for _, c := range made {
			if c.service() != service {
				continue
			}
			do := []string{"start", c.ID} // after a cut
			if service == "backend" {
				do = []string{"restart", "--time", "60", c.ID}
			}
			if _, err := i.engine(ctx, do...); err != nil {
				return err
			}
			if service == "frontend" {
				continue // the backend is what can fail, and only it leaves a mark
			}
			if err := i.healthy(ctx, c.ID, 6); err != nil {
				return err
			}
		}
	}
	return nil
}

// hasOpened stops the new backend and says whether it has acted. The file that kept it closed tells: the backend removes it
// before it does anything that somebody could notice. While it is there nobody can have changed anything, and the update may
// still go back. That is written down here, so that a cut does not send it forward again.
func (i *Installer) hasOpened(ctx context.Context, next *Next) (bool, error) {
	made, err := i.containers(ctx, projectLabel+"="+next.Project)
	if err != nil {
		return false, err
	}
	var backend []string
	for _, c := range made {
		if c.service() == "backend" {
			backend = append(backend, c.ID)
		}
	}
	policy := func(name string) error {
		if i.podman {
			return nil
		}
		return i.policy(ctx, name, backend...)
	}
	if len(backend) > 0 {
		if err := policy("no"); err != nil {
			return false, err
		}
		if _, err := i.engine(ctx, append([]string{"stop", "--time", "60"}, backend...)...); err != nil {
			return false, err
		}
	}
	switch state, err := i.copyState(ctx, next); {
	case err != nil:
		return false, err
	case state == copyUnknown:
		return false, &Problem{Code: "update_unknown"}
	case state == copyLost:
		return false, i.change(func(r *Record) { r.Next.Passed = false })
	case state == copyClosed:
		// Shut again before the word is given: after a cut the machine may start it once more, and this time it could come up.
		if _, err := i.helper(ctx, "echo closed > /data/.closed; sync; mv /data/.closed /data/closed; sync # shut again",
			next.Project+"_backend_data:/data"); err != nil {
			return false, err
		}
		return false, i.change(func(r *Record) { r.Next.Passed = false })
	}
	if len(backend) > 0 {
		if err := policy("always"); err != nil {
			return true, err
		}
		_, err = i.engine(ctx, append([]string{"start"}, backend...)...)
	}
	return true, err
}

// repair puts the version of this program in the place of one that opened and then stopped working. People may have used it, so
// a backup comes first.
func (i *Installer) repair(ctx context.Context, next *Next) error {
	if err := i.backups(ctx, next.Settings); err != nil {
		return err
	}
	if err := i.backupNow(ctx, next.Settings); err != nil {
		return err
	}
	if err := writeFiles(i.Dir, next.Settings, i.Images, i.restarts(nil)); err != nil {
		return err
	}
	if err := i.download(ctx, next.Settings); err != nil {
		return err
	}
	if err := i.start(ctx, next.Settings, core...); err != nil {
		return err
	}
	next.Version = i.Version
	return i.change(func(r *Record) { r.Next.Version = next.Version })
}

// openFailed is a fault after the point where the old server could still come back.
func (i *Installer) openFailed(err error) error {
	if err == nil {
		return nil
	}
	return errors.Join(&Problem{Code: "update_open"}, err)
}

// open lets the devices in, and then takes the old server away. used says that somebody may have saved something there
// after the new version had opened.
func (i *Installer) open(ctx context.Context, next *Next, used bool) error {
	// The gateways have one identity: the new one starts when the old one has stopped, and is made before that.
	if _, err := i.compose(ctx, next.Settings, append([]string{"--profile", "backup", "create", "--no-build"}, i.allowed(next.Settings)...)...); err != nil {
		return err
	}
	if i.closed() {
		if err := i.shutWays(ctx); err != nil {
			return err
		}
	} else if err := i.switchWays(ctx, next); err != nil && !i.closed() {
		return err
	}
	if err := i.start(ctx, next.Settings, i.allowed(next.Settings)...); err != nil {
		return err
	}
	// Somebody may have closed all access while they started. What comes next can fail, and the way would stay open.
	if i.closed() {
		if err := i.shutWays(ctx); err != nil {
			return err
		}
	}
	if err := i.backups(ctx, next.Settings); err != nil {
		return err
	}
	if !i.podman {
		ids, err := i.mine(ctx, next.Settings)
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := i.policy(ctx, restartAlways, id); err != nil && !i.closed() {
				return err
			}
		}
	}
	// An engine that began again in between, before it was told what starts by itself, leaves some of them off.
	made, err := i.madeFor(ctx, next, false)
	if err != nil {
		return err
	}
	for _, c := range made {
		if !c.State.Running && slices.Contains(core, c.service()) {
			if _, err := i.engine(ctx, "start", c.ID); err != nil {
				return err
			}
		}
	}
	if err := i.change(func(r *Record) {
		was := i.before(r)
		*r = Record{Settings: next.Settings, Version: next.Version, Ready: true, Old: r.Old, Project: next.Project, Closed: r.Closed, Both: true}
		r.Leaving = &Leaving{Project: was, Until: time.Now().Add(keepFor).UTC().Truncate(time.Second), Used: used}
		for _, key := range slices.Concat(copiedVolumes, socketVolumes) {
			r.Leaving.Volumes = append(r.Leaving.Volumes, was+"_"+key)
		}
	}); err != nil {
		return err
	}
	i.turnTo("")
	i.trying = false
	if i.closed() {
		return i.leave(ctx)
	}
	return errors.Join(i.gatewayUp(ctx, next.Settings), i.leave(ctx))
}

// before is the project of the server that an update started from.
func (i *Installer) before(r *Record) string {
	if r.Project != "" {
		return r.Project
	}
	return i.Engine.Project()
}

// healthy waits until a container says of itself that it is. One that has to start more often than most does not come up.
func (i *Installer) healthy(ctx context.Context, id string, most int) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	started, starts := "", 0
	for {
		now, err := i.inspect(ctx, id)
		if err != nil {
			return err
		}
		if len(now) != 1 || !now[0].State.Running {
			return &Problem{Code: "update_ended"}
		}
		if now[0].State.Health.Status == "healthy" {
			return nil
		}
		if now[0].State.StartedAt != started {
			started = now[0].State.StartedAt
			if starts++; starts > most {
				return &Problem{Code: "update_ended"}
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(i.wait):
		}
	}
}

// switchWays stops what carries the devices to the old server and starts it for the new one. An owner who is away reaches the
// guide through it, so after a cut the machine starts one of the two, but for a few quick commands in between.
func (i *Installer) switchWays(ctx context.Context, next *Next) error {
	old, err := i.left(ctx, next)
	if err != nil {
		return err
	}
	var stop, start []string
	for _, c := range slices.Backward(old) {
		if c.Running && slices.Contains(ways, c.Service) {
			stop = append(stop, c.ID)
		}
	}
	made, err := i.containers(ctx, projectLabel+"="+next.Project)
	if err != nil {
		return err
	}
	for _, service := range ways {
		for _, c := range made {
			if c.service() == service {
				start = append(start, c.ID)
			}
		}
	}
	stopAll := func() error {
		for _, id := range stop {
			if _, err := i.engine(ctx, "stop", "--time", "20", id); err != nil {
				return err
			}
		}
		return nil
	}
	// The old ones start with the machine also when they have been stopped, until the new ones do. An engine that began
	// again in between has started them once more, so they are stopped twice: two of them must never run.
	if !i.podman {
		if err := errors.Join(i.policy(ctx, "always", stop...), stopAll(), i.policy(ctx, "no", stop...)); err != nil {
			return err
		}
	}
	if err := stopAll(); err != nil {
		return err
	}
	if !i.podman {
		if err := i.policy(ctx, "always", start...); err != nil {
			return err
		}
	}
	for _, id := range start {
		if _, err := i.engine(ctx, "start", id); err != nil {
			log.Printf("A way for the devices is started once more: %v", err) // by start, which makes it anew
		}
	}
	return nil
}

// closed says whether somebody has closed all access. What carries the devices has to be gone then.
func (i *Installer) closed() bool {
	rec := i.Status().Record
	return rec != nil && rec.Closed
}

// GoBack gives up a version that has opened, because its owner says so. What was done in it since is missing in the old
// server, and is kept for a week.
func (i *Installer) GoBack(ctx context.Context) error {
	if rec := i.Status().Record; rec == nil || rec.Next == nil || !rec.Next.Passed {
		return &Problem{Code: "no_server"}
	}
	return i.run(ctx, "back", func(ctx context.Context) error {
		i.whole("settle")
		// The page can be older than what another one has done meanwhile.
		if next := i.Status().Record.Next; next != nil && next.Passed && !next.Back {
			if err := i.readyOld(ctx); err != nil {
				return err
			}
			if err := i.change(func(r *Record) { r.Next.Back = true }); err != nil {
				return err
			}
		}
		return i.settleUpdate(ctx)
	})
}

// readyOld makes sure that the old server can come back, before anything is taken from the new one, and that its database
// knows that time has passed. The new version goes on meanwhile: only the old database is started.
func (i *Installer) readyOld(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	project := i.before(i.Status().Record)
	there, err := i.engine(ctx, "volume", "ls", "--quiet")
	if err != nil {
		return err
	}
	for _, key := range copiedVolumes {
		if !slices.Contains(strings.Fields(there), project+"_"+key) {
			return &Problem{Code: "old_gone"}
		}
	}
	if err := i.roomToStart(ctx, 512<<10); err != nil {
		return err
	}
	id, err := i.oldDatabase(ctx)
	if err != nil || id == "" { // somebody has cleaned the containers away: they are made anew on the way back
		return err
	}
	if _, err = i.engine(ctx, "start", id); err == nil {
		if err = i.healthy(ctx, id, 3); err == nil {
			err = i.timeHasPassed(ctx, id)
		}
	}
	if err != nil {
		_, _ = i.engine(ctx, "stop", "--time", "60", id)
		return errors.Join(&Problem{Code: "old_not_ready"}, err)
	}
	return nil
}

func (i *Installer) oldDatabase(ctx context.Context) (string, error) {
	all, err := i.containers(ctx, projectLabel+"="+i.before(i.Status().Record))
	for _, c := range all {
		if c.service() == "postgres" {
			return c.ID, err
		}
	}
	return "", err
}

// roomToStart says whether the disk has kb left. On a full one PostgreSQL does not start.
func (i *Installer) roomToStart(ctx context.Context, kb int64) error {
	full := &Problem{Code: "no_room_back", Detail: "0.5 GB"}
	out, err := i.helper(ctx, `df -Pk /old | tail -n 1 | awk '{print $4}'`, i.before(i.Status().Record)+"_postgres_data:/old:ro")
	if err != nil {
		var f *failure
		if errors.As(err, &f) && strings.Contains(strings.ToLower(f.output), "no space left") {
			return errors.Join(full, err)
		}
		return err
	}
	free, err := strconv.ParseInt(strings.TrimSpace(out), 10, 64)
	if err != nil {
		return errNoAnswer
	}
	if free < kb {
		return full
	}
	return nil
}

// A version that was given up has counted on and has given its numbers to devices, as before a restore (settle-db.sql): one
// that slept would take the same number with other rules behind it for what it has already. And what somebody took back in
// that version, the deletion of an account or a dead man's switch, is on again here: it waits a week, for them to do it again.
const timePasses = `UPDATE mesh_epochs SET epoch = GREATEST(epoch, extract(epoch FROM now())::bigint);
UPDATE users SET scheduled_deletion_at = NOW() + INTERVAL '7 days' WHERE scheduled_deletion_at < NOW() + INTERVAL '7 days';
UPDATE dead_man_switch SET next_deadline_at = NOW() + INTERVAL '7 days', updated_at = NOW()
 WHERE status = 'active' AND next_deadline_at < NOW() + INTERVAL '7 days'`

func (i *Installer) timeHasPassed(ctx context.Context, postgres string) error {
	_, err := i.engine(ctx, "exec", postgres, "psql", "-U", "neronet", "-d", "neronet_db", "-v", "ON_ERROR_STOP=1", "-qc", timePasses)
	return err
}

// notBack is for the page: why the old server does not run.
func (i *Installer) notBack(ctx context.Context, err error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
	defer cancel()
	var full *Problem
	if e := i.roomToStart(ctx, 64<<10); errors.As(e, &full) {
		return errors.Join(full, err)
	}
	return errors.Join(&Problem{Code: "old_not_back", Detail: i.Dir}, err)
}

func (i *Installer) givenUp(ctx context.Context, next *Next) error {
	if err := i.back(ctx, next, true); err != nil {
		return i.notBack(ctx, err)
	}
	// Once more: the containers can have been made anew, or the machine can have come in between.
	id, err := i.oldDatabase(ctx)
	if err == nil {
		err = i.timeHasPassed(ctx, id)
	}
	if err != nil {
		return err
	}
	now := time.Now().UTC().Truncate(time.Second)
	l := &Leaving{Project: next.Project, Until: now.Add(keepFor), Used: true, Newer: true}
	for _, key := range slices.Concat(copiedVolumes, socketVolumes) {
		l.Volumes = append(l.Volumes, next.Project+"_"+key)
	}
	if err := i.change(func(r *Record) {
		r.Next, r.Leaving, r.WentBack = nil, l, &WentBack{Version: next.Version, Step: "settle", Code: "update_given_up", At: now}
	}); err != nil {
		return err
	}
	return i.leave(ctx)
}

// goBack starts the old server again and takes the copy away. why is the reason, which it returns.
func (i *Installer) goBack(ctx context.Context, why error) error {
	step := i.Status().Step
	defer i.step(step) // where it stopped is what the guide shows
	next := i.Status().Record.Next
	if next == nil {
		return why // nothing had been changed
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Minute)
	defer cancel()
	if err := i.back(ctx, next, false); err != nil {
		return errors.Join(i.notBack(ctx, err), why)
	}
	code := "failed_" + step
	var p *Problem
	if errors.As(why, &p) {
		code = p.Code
	}
	if err := i.change(func(r *Record) {
		r.Next, r.WentBack = nil, &WentBack{Version: next.Version, Step: step, Code: code, At: time.Now().UTC().Truncate(time.Second)}
	}); err != nil {
		return errors.Join(err, why)
	}
	_ = os.Remove(filepath.Join(i.Dir, trial))
	_ = os.RemoveAll(filepath.Join(i.Dir, beforeDir))
	return why
}

// back starts the old server first. Only then does it delete the copies, and what cannot be deleted yet is tried again later:
// that is no reason to stay without a server. keep leaves the data of the new version where it is.
func (i *Installer) back(ctx context.Context, next *Next, keep bool) error {
	// The new one stops starting with the machine, if it did already, and then the old one starts with it again.
	if err := i.notWithMachine(ctx, next.Project); err != nil {
		return err
	}
	old, err := i.left(ctx, next)
	if err != nil {
		return err
	}
	if !i.podman {
		for _, c := range old {
			if c.Running && !slices.Contains(ways, c.Service) {
				if err := i.policy(ctx, "always", c.ID); err != nil {
					return err
				}
			}
		}
	}
	if err := i.removeLabelled(ctx, helping+"="+i.Engine.Project()); err != nil {
		return err
	}
	_, err = os.Stat(filepath.Join(i.Dir, trial))
	made := err == nil
	if made {
		if err := i.takeAway(ctx, next.Project); err != nil {
			return err
		}
	}
	if made && !keep {
		// They can have filled the disk, and then the old database does not start. One that is still held is no reason to wait.
		short, cancel := context.WithTimeout(ctx, time.Minute)
		_ = i.removeVolumes(short, next.Project)
		cancel()
	}
	files := i.putBackFiles() // the containers that are there do not need them
	i.trying = false
	i.turnTo("")
	if err := i.makeAgain(ctx, next, old); err != nil {
		return errors.Join(files, err)
	}
	backend := untilHealthy
	if next.Broken {
		backend = asItWas
	}
	if err := i.startOld(ctx, old, backend, next.Started != ""); err != nil {
		// Something that was made late can hold what the old server needs, such as its port. The next try finds it gone.
		return errors.Join(err, i.takeAway(ctx, next.Project))
	}
	for _, c := range old {
		policy := c.Policy
		if policy == "unless-stopped" { // from before restarts: when the engine alone died, it would stay off
			policy = restartAlways
		}
		if !i.podman && policy != "" {
			if err := i.policy(ctx, policy, c.ID); err != nil && (!slices.Contains(ways, c.Service) || !i.closed()) {
				return err
			}
		}
	}
	if files != nil || !made || keep {
		return files
	}
	// Once more: what this program had asked for before a cut can have been made after they were taken away.
	if err := errors.Join(i.takeAway(ctx, next.Project), i.removeVolumes(ctx, next.Project)); err != nil {
		log.Printf("The copies of the update are not deleted yet: %v", err)
		i.set(func(s *Status) { s.Note = &Problem{Code: "copies_left"} })
		i.emptyLater(ctx, next.Project)
		return i.change(func(r *Record) { r.Copies = next.Project })
	}
	return nil
}

// What is asked of the backend of an old server that is started again.
type backendLook int

const (
	untilHealthy backendLook = iota
	untilRunning
	asItWas // it did not work before either
)

// startOld starts what ran of the old server. A stop that was asked for goes on when the command is ended, with this program
// or without it: until the last moment the container runs, starting it does nothing, and then it is off. So with stopped
// somebody looks for longer than a stop may take. What does not stay on by itself is said on the page and is no reason to
// stay in between: a newer version can be what repairs it. Without a database there is no server, so that is a fault.
func (i *Installer) startOld(ctx context.Context, old []oldContainer, backend backendLook, stopped bool) error {
	looks := 1
	if stopped {
		looks = 8
	}
	var leave []string
	if backend == asItWas {
		leave = []string{"backend"}
	}
	for faults := 0; ; {
		off, err := i.startOnce(ctx, old, backend, leave)
		if off != "" || err != nil {
			if ctx.Err() != nil {
				return errors.Join(ctx.Err(), err)
			}
			if faults++; faults >= 5 || errors.Is(err, context.DeadlineExceeded) { // one that hangs was waited for long enough
				if off == "" || off == "postgres" || off == "valkey" || err != nil && off != "backend" {
					return errors.Join(&Problem{Code: "old_not_running", Detail: off}, err)
				}
				log.Printf("%s of the old server does not come up: %v", off, err)
				i.set(func(s *Status) { s.Note = &Problem{Code: "old_not_up", Detail: off} })
				leave = append(leave, off)
				faults = 0
			}
		} else {
			faults = 0
		}
		if looks--; looks <= 0 && off == "" && err == nil {
			return nil
		}
		pause := 5 * i.wait
		if off != "" {
			pause = i.wait
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(pause):
		}
	}
}

// startOnce names what does not run in the end. Nobody looks at those to leave.
func (i *Installer) startOnce(ctx context.Context, old []oldContainer, backend backendLook, leave []string) (off string, err error) {
	shut := func(c oldContainer) bool { return slices.Contains(ways, c.Service) && i.closed() }
	for _, c := range old {
		if !c.Running || shut(c) {
			continue
		}
		if _, err := i.engine(ctx, "start", c.ID); err != nil && !shut(c) && !slices.Contains(leave, c.Service) {
			return c.Service, err
		}
	}
	for _, c := range old {
		if c.Running && c.Service == "backend" && backend == untilHealthy && !slices.Contains(leave, c.Service) {
			if err := i.healthy(ctx, c.ID, 3); err != nil {
				return c.Service, err
			}
		}
	}
	var ids []string
	for _, c := range old {
		if c.Running && !shut(c) && !slices.Contains(leave, c.Service) {
			ids = append(ids, c.ID)
		}
	}
	if len(ids) == 0 {
		return "", nil
	}
	now, err := i.inspect(ctx, ids...)
	if err != nil {
		return "", err
	}
	for _, c := range now {
		if !c.State.Running {
			return c.service(), nil
		}
	}
	return "", nil
}

// emptyLater is for copies that cannot be deleted now, if nobody opens the guide again: after a week they are emptied.
func (i *Installer) emptyLater(ctx context.Context, project string) {
	l := Leaving{Project: project, Until: time.Now().Add(keepFor)}
	for _, key := range copiedVolumes {
		l.Volumes = append(l.Volumes, project+"_"+key)
	}
	if err := i.forgetLater(ctx, l); err != nil {
		log.Printf("Nothing empties the copies if the guide is not opened again: %v", err)
	}
}

// clear deletes copies that could not be deleted when an update went back.
func (i *Installer) clear(ctx context.Context) error {
	rec := i.Status().Record
	if rec.Copies == "" || rec.Copies == i.project() {
		return nil
	}
	if err := errors.Join(i.removeLabelled(ctx, helping+"="+i.Engine.Project()), i.removeLabelled(ctx, forgetting+"="+i.Engine.Project()),
		i.takeAway(ctx, rec.Copies), i.removeVolumes(ctx, rec.Copies)); err != nil {
		i.emptyLater(ctx, rec.Copies)
		return errors.Join(&Problem{Code: "copies_left"}, err)
	}
	return i.change(func(r *Record) { r.Copies = "" })
}

// removeLabelled ends and removes every container with a label. One that was to go by itself may be going just now.
func (i *Installer) removeLabelled(ctx context.Context, label string) error {
	var failed error
	for range 10 {
		ids, err := i.engine(ctx, "ps", "--all", "--quiet", "--no-trunc", "--filter", "label="+label)
		if err != nil || strings.TrimSpace(ids) == "" {
			return err
		}
		// The volumes without a name go with their container. Those with one stay.
		if _, failed = i.engine(ctx, append([]string{"rm", "--force", "--volumes"}, strings.Fields(ids)...)...); failed == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(i.wait):
		}
	}
	return failed
}

// takeAway removes the containers and the networks of a project, and none of its data.
func (i *Installer) takeAway(ctx context.Context, project string) error {
	if err := i.removeLabelled(ctx, projectLabel+"="+project); err != nil {
		return err
	}
	if nets, err := i.engine(ctx, "network", "ls", "--quiet", "--filter", "label="+projectLabel+"="+project); err == nil {
		for _, id := range strings.Fields(nets) {
			if _, err := i.engine(ctx, "network", "rm", id); err != nil {
				log.Printf("An empty network is left: %v", err)
			}
		}
	}
	return nil
}

// makeAgain makes the containers of the old server that somebody has cleaned away. Their data and their files are there.
func (i *Installer) makeAgain(ctx context.Context, next *Next, there []oldContainer) error {
	var gone []string
	for _, c := range next.Containers {
		shut := slices.Contains(ways, c.Service) && i.closed()
		if c.Running && !shut && !slices.ContainsFunc(there, func(o oldContainer) bool { return o.ID == c.ID }) {
			gone = append(gone, c.Service)
		}
	}
	if len(gone) == 0 {
		return nil
	}
	_, err := i.compose(ctx, i.Status().Record.Settings, append([]string{"--profile", "backup", "up", "--detach", "--no-build", "--wait", "--wait-timeout", "600"}, gone...)...)
	return err
}

func (i *Installer) notWithMachine(ctx context.Context, project string) error {
	if i.podman {
		if now, err := i.boot.Project(i.unit()); err != nil || now != project {
			return err
		}
		i.turnTo("")
		return i.startsWithMachine(ctx)
	}
	all, err := i.containers(ctx, projectLabel+"="+project)
	if err != nil {
		return err
	}
	for _, c := range all {
		if p := c.HostConfig.RestartPolicy.Name; p != "no" && p != "" {
			if err := i.policy(ctx, "no", c.ID); err != nil {
				return err
			}
		}
	}
	return nil
}

// removeVolumes deletes the volumes that belong to one of the two projects alone, by name. What the two have in common is
// never touched: some of it goes by the same first name.
func (i *Installer) removeVolumes(ctx context.Context, project string) error {
	there, err := i.engine(ctx, "volume", "ls", "--quiet")
	if err != nil {
		return err
	}
	var names []string
	for _, key := range slices.Concat(copiedVolumes, socketVolumes) {
		if name := project + "_" + key; slices.Contains(strings.Fields(there), name) {
			names = append(names, name)
		}
	}
	if len(names) == 0 {
		return nil
	}
	_, err = i.engine(ctx, append([]string{"volume", "rm"}, names...)...)
	return err
}

// leave takes away what is still there of the server before the update: its containers at once, because they are the only
// way to two servers, and its data when the first backup of the new version was made and read back. If that does not come,
// a container empties them after a week: they hold what people delete from now on, and are not encrypted.
func (i *Installer) leave(ctx context.Context) error {
	rec := i.Status().Record
	if rec == nil || rec.Leaving == nil {
		return nil
	}
	i.whole("settle")
	l := *rec.Leaving
	if l.Project == i.project() {
		return errors.New("the server that runs is not the one to take away")
	}
	if err := i.takeAway(ctx, l.Project); err != nil {
		return err
	}
	_ = os.Remove(filepath.Join(i.Dir, trial))
	_ = os.RemoveAll(filepath.Join(i.Dir, beforeDir))
	if err := i.forgetLater(ctx, l); err != nil {
		return err
	}
	if l.Used {
		if time.Now().After(l.Until) {
			return i.tidy(ctx, true)
		}
		code := "old_used_too"
		if l.Newer {
			code = "new_data_kept"
		}
		i.set(func(s *Status) { s.Note = &Problem{Code: code, Detail: l.Until.Format(time.DateOnly)} })
		return nil
	}
	if err := i.backupNow(ctx, rec.Settings); err != nil {
		log.Printf("The first backup of the new version was not made: %v", err)
		i.set(func(s *Status) { s.Note = &Problem{Code: "old_copy_kept", Detail: l.Until.Format(time.DateOnly)} })
		return nil
	}
	return i.tidy(ctx, false)
}

// tidy deletes the data of the server before the last update. What somebody may have saved there afterwards goes only
// when all of it has to.
func (i *Installer) tidy(ctx context.Context, all bool) error {
	rec := i.Status().Record
	if rec == nil || rec.Leaving == nil || (rec.Leaving.Used && !all) {
		return nil
	}
	if err := i.removeLabelled(ctx, forgetting+"="+i.Engine.Project()); err != nil {
		return err
	}
	if err := i.removeVolumes(ctx, rec.Leaving.Project); err != nil {
		return err
	}
	return i.change(func(r *Record) { r.Leaving = nil })
}

// forgetLater starts the container that empties the volumes when their time has come.
func (i *Installer) forgetLater(ctx context.Context, l Leaving) error {
	if err := i.removeLabelled(ctx, forgetting+"="+i.Engine.Project()); err != nil {
		return err
	}
	there, err := i.engine(ctx, "volume", "ls", "--quiet")
	if err != nil {
		return err
	}
	args := []string{"run", "--detach", "--restart", restartAlways, "--label", forgetting + "=" + i.Engine.Project()}
	n := 0
	for _, name := range l.Volumes {
		if slices.Contains(strings.Fields(there), name) {
			args = append(args, "--volume", fmt.Sprintf("%s:/old/%d", name, n))
			n++
		}
	}
	if n == 0 {
		return nil
	}
	args = append(args, "--network", "none", "--pids-limit", "20", "--read-only", "--user", "0:0", "--security-opt", "no-new-privileges:true",
		"--cap-drop", "ALL", "--cap-add", "DAC_OVERRIDE", "--cap-add", "FOWNER", "--entrypoint", "sh", i.Images.Backup, "-c",
		fmt.Sprintf(`trap exit TERM; while [ "$(date +%%s)" -lt %d ]; do sleep 600 & wait $!; done; find /old -mindepth 2 -delete; while :; do sleep 86400 & wait $!; done`, l.Until.Unix()))
	_, err = i.engine(ctx, args...)
	return err
}

// CloseAccess takes away what carries the devices, at once and also while an update runs: until the new version is open
// nobody can take a device's access away, and this is the way to cut off a stolen phone.
//
// The containers go first and the word comes after them. A container that is gone does not start with the machine, with
// either engine, so that a cut in the middle never brings back what was taken away. Settle then finds the word missing.
func (i *Installer) CloseAccess(ctx context.Context) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	i.set(func(s *Status) { s.Closing, i.reshut = true, true })
	ctx = context.WithoutCancel(ctx) // whoever asked may have closed the page
	// Without the word nobody could open again. So nothing is taken away where it cannot be written.
	if err := i.change(func(*Record) {}); err != nil {
		return err
	}
	removed := i.removeWays(ctx)
	// It is written also after a fault: then the end of every task, and the next start of this program, go on with it.
	if err := i.change(func(r *Record) { r.Closed = true }); err != nil {
		return errors.Join(removed, err)
	}
	return i.shutWays(ctx) // a task may have started one before it could read the word
}

// runningWays are the containers that carry devices now, of both projects. There are none with Podman, whose unit starts
// everything there is.
func (i *Installer) runningWays(ctx context.Context) ([]container, error) {
	podman, err := i.Engine.Podman(ctx)
	if err != nil || podman {
		return nil, err
	}
	all, err := i.allWays(ctx)
	return slices.DeleteFunc(all, func(c container) bool { return !c.State.Running }), err
}

// allWays are the containers that carry devices, of both projects, running or not.
func (i *Installer) allWays(ctx context.Context) ([]container, error) {
	var there []container
	for _, project := range []string{i.Engine.Project(), i.Engine.Project() + secondly} {
		all, err := i.containers(ctx, projectLabel+"="+project)
		if err != nil {
			return nil, err
		}
		for _, c := range all {
			if slices.Contains(ways, c.service()) {
				there = append(there, c)
			}
		}
	}
	return there, nil
}

// closedByCut writes the word that a cut kept from being written: this server has ways for the devices, and all of them
// were taken away. Only so does the page offer to open them again.
func (i *Installer) closedByCut(ctx context.Context, s Settings) error {
	if len(waysOf(s)) == 0 {
		return nil
	}
	there, err := i.allWays(ctx)
	if err != nil || len(there) > 0 {
		return err
	}
	return i.change(func(r *Record) { r.Closed = true })
}

// waysBack repairs what a cut left while an earlier version of this program was closing: access is open, and after the next
// start of the machine no device would get in.
func (i *Installer) waysBack(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	there, err := i.runningWays(ctx)
	for _, c := range there {
		if policy := c.HostConfig.RestartPolicy.Name; policy == "no" || policy == "" {
			err = errors.Join(err, i.policy(ctx, restartAlways, c.ID))
		}
	}
	return err
}

// shutWays is what ends closing, and every task while access is closed.
func (i *Installer) shutWays(ctx context.Context) error {
	if err := i.removeWays(ctx); err != nil {
		return err
	}
	i.set(func(s *Status) { s.Closing = false })
	return nil
}

// removeWays removes every container that carries devices, of both projects, and looks until none is left: something can be
// starting them just now. Removed and not only stopped, because a stopped one can start again with the machine.
func (i *Installer) removeWays(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	for range 10 {
		there, err := i.allWays(ctx)
		if err != nil {
			return err
		}
		if len(there) == 0 {
			return nil
		}
		// One that cannot be removed does not keep the others.
		var failed error
		for _, c := range there {
			if _, err := i.engine(ctx, "rm", "--force", c.ID); err != nil {
				failed = errors.Join(failed, err)
			}
		}
		if failed != nil {
			return failed
		}
	}
	return &Problem{Code: "still_open"}
}

// OpenAccess lets the devices in again. Until they are, access counts as closed, and a cut or a fault leaves it so.
func (i *Installer) OpenAccess(ctx context.Context) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready || !rec.Closed {
		return &Problem{Code: "no_server"}
	}
	return i.run(ctx, "access", func(ctx context.Context) error {
		i.set(func(*Status) { i.reshut = false })
		i.step("start")
		args := []string{"up", "--detach", "--no-build", "--no-deps", "--wait", "--wait-timeout", "300"}
		if _, err := i.up(ctx, rec.Settings, args, waysOf(rec.Settings)...); err != nil {
			return err
		}
		if err := i.gatewayUp(ctx, rec.Settings); err != nil {
			return err
		}
		return i.change(func(r *Record) {
			i.mu.Lock()
			defer i.mu.Unlock()
			r.Closed = i.reshut
		})
	})
}

// allowed are the services to start: all, which is no name, or those that carry no devices.
func (i *Installer) allowed(s Settings) []string {
	if !i.closed() {
		return nil
	}
	return slices.DeleteFunc(servicesOf(s), func(name string) bool { return slices.Contains(ways, name) || name == "backup" })
}

func waysOf(s Settings) []string {
	return slices.DeleteFunc(servicesOf(s), func(name string) bool { return !slices.Contains(ways, name) })
}

// settleUpdate ends an update that was cut in the middle.
func (i *Installer) settleUpdate(ctx context.Context) error {
	next := i.Status().Record.Next
	if next == nil {
		if err := i.clear(ctx); err != nil {
			log.Printf("The copies of the update are not deleted yet: %v", err)
			i.set(func(s *Status) { s.Note = &Problem{Code: "copies_left"} })
		}
		return i.leave(ctx)
	}
	if next.Passed && !next.Back { // it may have been open: handOver finds out, and whether there still is a way back
		err := i.handOver(ctx)
		if rec := i.Status().Record; err != nil && rec.Next == nil && rec.WentBack != nil {
			log.Printf("The new version was given up: %v", err)
			return nil // the server runs as before, and the page says why
		}
		return err
	}
	if next.Back {
		return i.givenUp(ctx, next)
	}
	if err := i.back(ctx, next, false); err != nil {
		return i.notBack(ctx, err)
	}
	if err := i.change(func(r *Record) {
		r.Next, r.WentBack = nil, &WentBack{Version: next.Version, Step: "settle", Code: "update_cut", At: time.Now().UTC().Truncate(time.Second)}
	}); err != nil {
		return err
	}
	_ = os.Remove(filepath.Join(i.Dir, trial))
	_ = os.RemoveAll(filepath.Join(i.Dir, beforeDir))
	return nil
}

// overlayVolumes names the volumes that an earlier project made and this one goes on using. Compose never deletes those.
func overlayVolumes(s Settings) string {
	if len(s.Volumes) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("volumes:\n")
	for _, key := range slices.Sorted(maps.Keys(s.Volumes)) {
		fmt.Fprintf(&b, "  %s:\n    external: true\n    name: %q\n", key, s.Volumes[key])
	}
	return b.String()
}
