//go:build engine

package serversetup

import (
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const updated = "neronet-server-test-e"

// TestEngineUpdate brings a real server up to date again and again. The engine is killed at every step that changes something.
func TestEngineUpdate(t *testing.T) {
	images := realImages(t)
	if os.Getenv("NERONET_TEST_CUT") == "" {
		t.Fatal("set NERONET_TEST_CUT to the command that kills the engine and starts it again")
	}
	home := Settings{Reach: Home, Address: HomeAddress()}
	dir := t.TempDir()
	ca := filepath.Join(dir, "certs", "ca.crt")
	i := realAt(t, "v1.0.0", dir, updated, images)
	defer remove(t, i, home)
	settle(t, "the installation", i, home, i.Install(ctx, home, me))
	if os.Getenv("NERONET_TEST_UNIT") != "" {
		t.Cleanup(func() { _ = systemd{}.Remove(ctx, updated+".service") })
	}
	gateway := gatewayOf(t, i, home)
	nameless := func() int {
		return len(strings.Fields(docker(t, "volume", "ls", "--quiet", "--filter", "label=com.docker.volume.anonymous")))
	}
	namelessBefore := nameless()
	policies := func(project string) map[string]string {
		all := map[string]string{}
		for _, id := range strings.Fields(docker(t, "ps", "--quiet", "--filter", "label="+projectLabel+"="+project)) {
			all[id] = docker(t, "inspect", "--format", "{{.HostConfig.RestartPolicy.Name}}", id)
		}
		return all
	}
	whole := func(i *Installer) {
		t.Helper()
		project := i.project()
		other := updated
		if project == updated {
			other += secondly
		}
		comesBack(t, project)
		if now := gatewayOf(t, i, home); now != gateway {
			t.Fatalf("the gateway was %s and is %s", gateway, now)
		}
		if there := up(t, other); len(there) > 0 {
			t.Fatalf("%v of the other server run", there)
		}
	}
	was := policies(updated)

	serves := updated
	for _, step := range []string{"stop", "carry", "start", "check", "switch", "open"} {
		if serves != updated {
			break // the cut came late enough for the update to be finished
		}
		killedAt(t, dir, step, "v1.1.0")
		cut(t)
		if step != "switch" && step != "open" {
			comesBack(t, updated)
		}
		after := realAt(t, "v1.1.0", dir, updated, images)
		after.wait = time.Second / 2
		settle(t, "putting things in order after "+step, after, home, after.Settle(ctx))
		whole(after)
		rec := after.Status().Record
		if serves = after.project(); serves == updated {
			if rec.Version != "v1.0.0" || rec.WentBack == nil || rec.WentBack.Code != "update_cut" {
				t.Fatalf("after %s: %+v", step, rec)
			}
			if now := policies(updated); !maps.Equal(was, now) {
				t.Fatalf("after %s the old server starts in another way: %v, was %v", step, now, was)
			}
		} else if rec.Version != "v1.1.0" {
			t.Fatalf("after %s: %+v", step, rec)
		}
		t.Logf("cut at %s: %s serves with %s", step, serves, rec.Version)
	}
	i = realAt(t, "v1.1.0", dir, updated, images)
	i.wait = time.Second / 2
	if serves == updated {
		settle(t, "the first update", i, home, i.Update(ctx, false))
	}
	whole(i)
	signIn(t, home.URL(), ca, nil) // not every time: somebody who tries often has to wait

	// A version whose own look at the data fails is not used, and the one before it is there again.
	bad := images
	bad.Backend = updated + "-bad:1"
	refuses := filepath.Join(t.TempDir(), "check-update.js")
	if err := os.WriteFile(refuses, []byte("if (process.argv[2] !== 'migrated') process.exit(1);\nconsole.log('NERONET-CHECK {}');\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	docker(t, "create", "--name", updated+"-bad", images.Backend)
	docker(t, "cp", refuses, updated+"-bad:/app/scripts/check-update.js")
	docker(t, "commit", updated+"-bad", bad.Backend)
	docker(t, "rm", updated+"-bad")
	t.Cleanup(func() { _ = exec.Command("docker", "rmi", "--force", bad.Backend).Run() })
	before := i.project()
	was = policies(before)
	i = realAt(t, "v1.2.0", dir, updated, bad)
	i.wait = time.Second / 2
	if err := i.Update(ctx, false); err != nil {
		t.Fatal(err)
	}
	next := updated
	if before == updated {
		next += secondly
	}
	for held := false; i.Status().Phase == "working"; time.Sleep(100 * time.Millisecond) {
		// As a copy that goes on although its command was ended: it holds the volume that is to go.
		if !held && i.Status().Step == "check" {
			docker(t, "run", "--detach", "--rm", "--label", helping+"="+updated, "--volume", next+"_postgres_data:/held", "--entrypoint", "sleep", images.Backup, "900")
			held = true
		}
	}
	if s := i.Status(); s.Record.Copies != "" || strings.Contains(docker(t, "volume", "ls", "--quiet"), next+"_postgres_data") {
		t.Errorf("a copy is left: %+v", s.Record)
	}
	if s := i.Status(); s.Phase != "failed" || s.Record.Version != "v1.1.0" || s.Record.WentBack == nil || s.Record.WentBack.Code != "update_check" || i.project() != before {
		t.Fatalf("a version that fails: %+v %+v %+v", s, s.Problem, s.Record.WentBack)
	}
	t.Logf("a bad version: %+v, %+v", i.Status().Problem, i.Status().Record.WentBack)
	whole(i)
	if now := policies(before); !maps.Equal(was, now) {
		t.Fatalf("after a bad version the old server starts in another way: %v, was %v", now, was)
	}

	// One that ends after it has opened stays, until its owner gives it up or a later one repairs it.
	ends := images
	ends.Backend = updated + "-ends:1"
	stops := filepath.Join(t.TempDir(), "ServerStops.js")
	if err := os.WriteFile(stops, []byte("module.exports = { look() {}, last() {}, start() { throw new Error('no'); } };\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	docker(t, "create", "--name", updated+"-ends", images.Backend)
	docker(t, "cp", stops, updated+"-ends:/app/services/ServerStops.js")
	docker(t, "commit", updated+"-ends", ends.Backend)
	docker(t, "rm", updated+"-ends")
	t.Cleanup(func() { _ = exec.Command("docker", "rmi", "--force", ends.Backend).Run() })
	fails := func(i *Installer, forget bool) {
		t.Helper()
		i.wait = time.Second / 2
		if err := i.Update(ctx, forget); err != nil {
			t.Fatal(err)
		}
		for i.Status().Phase == "working" {
			time.Sleep(100 * time.Millisecond)
		}
		if s := i.Status(); s.Phase != "failed" || s.Problem.Code != "update_open" || s.Record.Next == nil {
			t.Fatalf("a version that ends: %+v %+v", s, s.Problem)
		}
	}
	i = realAt(t, "v1.2.0", dir, updated, ends)
	fails(i, false)
	settle(t, "going back to the version of before", i, home, i.GoBack(ctx))
	whole(i)
	if s := i.Status(); i.project() != before || s.Record.Leaving == nil || !s.Record.Leaving.Newer || s.Note == nil || s.Note.Code != "new_data_kept" {
		t.Fatalf("given up: %+v %+v", s.Record, s.Note)
	}
	if now := policies(before); !maps.Equal(was, now) {
		t.Fatalf("after going back the old server starts in another way: %v, was %v", now, was)
	}
	if got := code(i.Update(ctx, false)); got != "old_data_waits" {
		t.Fatalf("an update that would delete what is kept: %q", got)
	}

	signIn(t, home.URL(), ca, nil)
	fails(i, true)
	i = realAt(t, "v1.2.1", dir, updated, images)
	settle(t, "the repair by a later version", i, home, i.Settle(ctx))
	if i.project() == before {
		t.Fatalf("still %s", before)
	}
	whole(i)
	cut(t)
	whole(i)
	var left []string
	for _, name := range strings.Fields(docker(t, "volume", "ls", "--quiet")) {
		if slices.ContainsFunc(copiedVolumes, func(key string) bool { return name == before+"_"+key }) {
			left = append(left, name)
		}
	}
	if len(left) > 0 || i.Status().Record.Leaving != nil {
		t.Errorf("left of the version before: %v, %+v", left, i.Status().Record.Leaving)
	}
	if now := nameless(); now > namelessBefore {
		t.Errorf("%d volumes without a name, there were %d", now, namelessBefore)
	}
	if err := i.CloseAccess(ctx); err != nil {
		t.Fatal(err)
	}
	if there := up(t, i.project()); slices.Contains(there, "gateway") || !slices.Contains(there, "backend") {
		t.Errorf("with all access closed %v run", there)
	}
	cut(t)
	comesBack(t, i.project())
	if there := up(t, i.project()); slices.Contains(there, "gateway") {
		t.Error("a cut opened the access again")
	}
	settle(t, "letting the devices in again", i, home, i.OpenAccess(ctx))
	whole(i)
	signIn(t, home.URL(), ca, nil)
}
