package serversetup

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"golang.org/x/mod/semver"

	"github.com/sovereign/proxy/v4/internal/durable"
)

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
	return fmt.Appendf(nil, "NeroNet recovery sheet for %s, %s\n\nKeep it apart from the server and from the backups, where nobody else reads it. Without it the backups cannot be opened.\n\n%s",
		rec.URL(), time.Now().Format(time.DateOnly), env), nil
}

// secretRE is what the program makes itself, or what somebody chose for a server that was taken over later. A sheet is a
// file somebody hands over, and its values end up in .env, where only these characters stand for themselves.
var secretRE = regexp.MustCompile(`^([A-Za-z0-9_./:,@%+=~*-]{8,256}|'[^'\r\n]{8,256}')$`)

// readSheet takes the secrets out of a recovery sheet, and nothing else.
func readSheet(text string) (map[string]string, error) {
	all, kept := parseEnv(text), map[string]string{}
	for _, secret := range secrets {
		v := all[secret.name]
		if !secretRE.MatchString(v) {
			return nil, &Problem{Code: "bad_sheet", Detail: secret.name}
		}
		kept[secret.name] = v
	}
	return kept, nil
}

// Copy makes a backup now, for WriteCopy to hand over.
func (i *Installer) Copy(ctx context.Context) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	return i.run(ctx, "copy", func(ctx context.Context) error { return i.backupNow(ctx, rec.Settings) })
}

func (i *Installer) backupNow(ctx context.Context, s Settings) error {
	i.step("copy")
	ctx, cancel := context.WithTimeout(ctx, time.Hour)
	defer cancel()
	before := i.lastBackup(ctx, s)
	_, err := i.compose(ctx, s, "exec", "--no-TTY", "backup", "neronet-backup", "once")
	if err == nil {
		return nil
	}
	// The one here may be made and read back, and only the copy elsewhere missing: a disk that is unplugged, a NAS that is
	// off. That is no reason to stay on an old version.
	if now := i.lastBackup(ctx, s); now.set != "" && now.set != before.set && now.copyFailed {
		i.set(func(s *Status) { s.Note = &Problem{Code: "second_copy_failed"} })
		return nil
	}
	return err
}

type backupState struct {
	set        string // the newest backup that was made and read back
	copyFailed bool   // it could not be copied to the second place
}

var lastSetRE = regexp.MustCompile(`(?m)^last good backup: set (\S+),`)

func (i *Installer) lastBackup(ctx context.Context, s Settings) backupState {
	out, err := i.compose(ctx, s, "exec", "--no-TTY", "backup", "neronet-backup", "status")
	if err != nil {
		return backupState{}
	}
	var b backupState
	if m := lastSetRE.FindStringSubmatch(out); m != nil {
		b.set = m[1]
	}
	b.copyFailed = strings.Contains(out, "secondary copy:   FAILED")
	return b
}

// WriteCopy writes the backups as one file. They are encrypted: only the recovery sheet opens them.
func (i *Installer) WriteCopy(ctx context.Context, w io.Writer) error {
	rec := i.Status().Record
	if rec == nil || !rec.Ready {
		return &Problem{Code: "no_server"}
	}
	// The lock keeps a backup that starts meanwhile from deleting what is being read.
	_, err := i.piped(ctx, rec.Settings, Pipes{Out: w}, "exec", "--no-TTY", "backup",
		"flock", "-x", "/work/neronet-backup.lock", "tar", "-C", "/repo", "-cf", "-", ".")
	return err
}

// copyFile is where a backup waits for its restore.
const copyFile = "restore.tar"

// TakeCopy receives the file that WriteCopy made on the old server.
func (i *Installer) TakeCopy(r io.Reader) error {
	i.mu.Lock()
	busy := i.busy
	i.mu.Unlock()
	if busy {
		return &Problem{Code: "busy"}
	}
	if err := os.MkdirAll(i.Dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(i.Dir, ".new-*") // for the owner only
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	n, err := io.Copy(f, r)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if n == 0 {
		return &Problem{Code: "bad_copy"}
	}
	return durable.Rename(f.Name(), filepath.Join(i.Dir, copyFile))
}

// Restore makes this machine the server that a copy was taken from. TakeCopy comes first. An installation that was begun
// here with other secrets is in the way: it is deleted only when replace says so.
func (i *Installer) Restore(ctx context.Context, s Settings, sheet string, replace bool) error {
	s, err := s.chosen()
	if err != nil {
		return err
	}
	s.Door, s.Waker, s.Strict, s.Signed = false, false, false, false // buttons for later
	given, err := readSheet(sheet)
	if err != nil {
		return err
	}
	if rec := i.Status().Record; rec != nil && rec.Ready {
		return &Problem{Code: "already_there"}
	}
	if _, err := os.Stat(filepath.Join(i.Dir, copyFile)); err != nil {
		return &Problem{Code: "bad_copy"}
	}
	if err := i.alone(ctx); err != nil {
		return err
	}
	have, err := readEnv(i.Dir)
	if err != nil {
		return err
	}
	begun := have["POSTGRES_PASSWORD"] != "" && have["POSTGRES_PASSWORD"] != given["POSTGRES_PASSWORD"]
	if begun && !replace {
		return &Problem{Code: "begun_here"}
	}
	return i.run(ctx, "restore", func(ctx context.Context) error { return i.restore(ctx, s, given, begun) })
}

var setRE = regexp.MustCompile(`\b\d{8}T\d{6}Z\b`)

func (i *Installer) restore(ctx context.Context, s Settings, given map[string]string, begun bool) error {
	if begun {
		// Its database would refuse the secrets of the backup.
		if rec := i.Status().Record; rec != nil {
			if _, err := i.compose(ctx, rec.Settings, "--profile", "backup", "down", "--volumes", "--remove-orphans"); err != nil {
				return err
			}
		}
	}
	if err := i.prepare(ctx, s, given); err != nil {
		return err
	}

	i.step("data")
	if _, err := i.compose(ctx, s, "--profile", "backup", "rm", "--stop", "--force", "backend", "gateway", "backup"); err != nil {
		return err
	}
	if _, err := i.compose(ctx, s, "up", "--detach", "--no-build", "--wait", "postgres"); err != nil {
		return err
	}
	tool := func(pipes Pipes, args ...string) (string, error) {
		return i.piped(ctx, s, pipes, append([]string{"--profile", "restore", "run", "--rm", "--no-deps", "--no-TTY"}, args...)...)
	}
	saved, err := os.Open(filepath.Join(i.Dir, copyFile))
	if err != nil {
		return err
	}
	_, err = tool(Pipes{In: saved}, "--entrypoint", "sh", "backup-restore", "-c", "find /repo -mindepth 1 -delete && tar -C /repo -xf -")
	_ = saved.Close()
	if err != nil {
		return errors.Join(&Problem{Code: "bad_copy"}, err)
	}
	out, err := tool(Pipes{}, "backup-restore", "resolve-set", "primary", "latest")
	if err != nil {
		if strings.Contains(out, "wrong password") {
			return errors.Join(&Problem{Code: "wrong_sheet"}, err)
		}
		return errors.Join(&Problem{Code: "bad_copy"}, err)
	}
	sets := setRE.FindAllString(out, -1)
	if len(sets) == 0 {
		return &Problem{Code: "bad_copy"}
	}
	set := sets[len(sets)-1]
	for _, args := range [][]string{
		{"restore-db", "--replace"}, {"restore-volume", "--replace"}, {"restore-gateway", "--replace"}, {"verify-db"}, {"verify-volume"},
	} {
		if _, err := tool(Pipes{}, append(append([]string{"backup-restore"}, args...), "--set", set)...); err != nil {
			return err
		}
	}
	// As scripts/ops/restore.sh does: devices know higher version numbers than the backup, and nobody could check in to a
	// dead man's switch meanwhile.
	if _, err := tool(Pipes{}, "backup-restore", "settle-db"); err != nil {
		return err
	}
	if err := i.start(ctx, s); err != nil {
		return err
	}
	if err := i.finish(ctx, s); err != nil {
		return err
	}
	return os.Remove(filepath.Join(i.Dir, copyFile))
}

// Update brings the server to the version of this program. A backup is made first, and without it nothing changes.
func (i *Installer) Update(ctx context.Context) error {
	rec := i.Status().Record
	switch {
	case rec == nil || !rec.Ready:
		return &Problem{Code: "no_server"}
	case semver.Compare(i.Version, rec.Version) <= 0:
		return &Problem{Code: "not_newer"}
	}
	return i.run(ctx, "update", func(ctx context.Context) error {
		if err := i.backupNow(ctx, rec.Settings); err != nil {
			return err
		}
		i.step("files")
		s := rec.Settings
		s.Waker = i.HomeNetwork().Open != "" // a server from before it existed gets it now
		if err := writeFiles(i.Dir, s, i.Images, nil); err != nil {
			return err
		}
		if err := i.download(ctx, s); err != nil {
			return err
		}
		// A file mounted into a container stays the old one until the container is made again.
		if err := i.start(ctx, s, "--force-recreate"); err != nil {
			return err
		}
		if err := i.backups(ctx, s); err != nil {
			return err
		}
		if err := i.startsWithMachine(ctx); err != nil {
			return err
		}
		return i.remember(Record{Settings: s, Version: i.Version, Ready: true})
	})
}
