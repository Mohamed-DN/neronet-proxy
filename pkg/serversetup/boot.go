package serversetup

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/internal/durable"
)

// Docker starts containers again with the machine by itself. Podman has no program that is always there, so systemd has
// to do it: one unit, which starts the containers of one project. Whose they are is one line of one file, and a file is
// replaced as a whole: while a server is taken over there is no moment when the machine would start both servers, or none.
type starter interface {
	// Here says whether the machine has what this needs.
	Here(ctx context.Context) bool
	// Restarts says whether Podman's own unit starts containers by their policy, which would get in the way.
	Restarts(ctx context.Context) bool
	// Project is what the unit of that name starts, empty when there is none.
	Project(unit string) (string, error)
	// Set makes the unit start that project with the machine.
	Set(ctx context.Context, unit, project string) error
	// Remove takes the unit away.
	Remove(ctx context.Context, unit string) error
	// Others are the units that somebody made to start the server in that folder.
	Others(ctx context.Context, project, folder string) ([]string, error)
	// Switch tells units to start with the machine, or not to. What they started goes on running.
	Switch(ctx context.Context, on bool, units ...string) error
}

// systemd is the starter of a real machine: of the whole of it for its administrator, otherwise of one account.
type systemd struct{}

func (systemd) folder() (string, error) {
	if os.Geteuid() == 0 {
		return "/etc/systemd/system", nil
	}
	base, err := os.UserConfigDir()
	return filepath.Join(base, "systemd", "user"), err
}

func (systemd) run(ctx context.Context, args ...string) (string, error) {
	if os.Geteuid() != 0 {
		args = append([]string{"--user"}, args...)
	}
	ctx, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", args...).CombinedOutput()
	if err != nil {
		return "", &failure{err: fmt.Errorf("systemctl %s: %w", args[len(args)-1], err), output: string(out)}
	}
	return string(out), nil
}

func (s systemd) Here(ctx context.Context) bool {
	if _, err := exec.LookPath("podman"); err != nil {
		return false
	}
	_, err := s.run(ctx, "show-environment")
	return err == nil
}

func (s systemd) Restarts(ctx context.Context) bool {
	_, err := s.run(ctx, "is-enabled", "--quiet", "podman-restart.service")
	return err == nil
}

const unitProject = "# project: "

func (s systemd) Project(unit string) (string, error) {
	dir, err := s.folder()
	if err != nil {
		return "", err
	}
	b, err := os.ReadFile(filepath.Join(dir, unit))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	for line := range strings.Lines(string(b)) {
		if name, ok := strings.CutPrefix(line, unitProject); ok {
			return strings.TrimSpace(name), nil
		}
	}
	return "", nil
}

func unitFor(podman, project string, root bool) string {
	target := "default.target"
	if root {
		target = "multi-user.target"
	}
	// Podman tells a container that failed to start from one that was started before, so doing it again does no harm. An
	// address of the home network can be a little late after the machine has started.
	return "# Written by neronet-server. Changes made here are lost.\n" + unitProject + project + `
[Unit]
Description=NeroNet server
StartLimitIntervalSec=0

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart="` + podman + `" start --all --filter "label=com.docker.compose.project=` + project + `"
ExecStart=-"` + podman + `" start --all --filter "label=` + forgetting + `"
TimeoutStartSec=10min
Restart=on-failure
RestartSec=15

[Install]
WantedBy=` + target + "\n"
}

var projectRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

func (s systemd) Set(ctx context.Context, unit, project string) error {
	podman, err := exec.LookPath("podman")
	if err != nil {
		return err
	}
	dir, err := s.folder()
	if err != nil {
		return err
	}
	if !projectRE.MatchString(project) {
		return fmt.Errorf("%q is not the name of a project", project)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	if err := durable.Write(filepath.Join(dir, unit), []byte(unitFor(podman, project, os.Geteuid() == 0)), 0o644); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		// Without this the account's units start only when somebody signs in. A machine may leave it to its administrator.
		if out, err := exec.CommandContext(ctx, "loginctl", "enable-linger").CombinedOutput(); err != nil {
			log.Printf("After a restart of this computer the server waits until you sign in. The administrator can change that with \"loginctl enable-linger\" and your account name: %v %s", err, out)
		}
	}
	if _, err := s.run(ctx, "daemon-reload"); err != nil {
		return err
	}
	_, err = s.run(ctx, "enable", unit)
	return err
}

func (s systemd) Remove(ctx context.Context, unit string) error {
	dir, err := s.folder()
	if err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(dir, unit)); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if _, err := s.run(ctx, "disable", unit); err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(dir, unit)); err != nil {
		return err
	}
	_, err = s.run(ctx, "daemon-reload")
	return err
}

func (s systemd) Switch(ctx context.Context, on bool, units ...string) error {
	if len(units) == 0 {
		return nil
	}
	word := "disable"
	if on {
		word = "enable"
	}
	_, err := s.run(ctx, append([]string{word}, units...)...)
	return err
}

// pathRE finds the programs that a unit runs.
var pathRE = regexp.MustCompile(`(?:/|%h/)[^\s"';]+`)

func (s systemd) Others(ctx context.Context, project, folder string) ([]string, error) {
	dir, err := s.folder()
	if err != nil {
		return nil, err
	}
	out, err := s.run(ctx, "list-unit-files", "--type=service", "--state=enabled", "--no-legend", "--plain")
	if err != nil {
		return nil, err
	}
	home, _ := os.UserHomeDir()
	names := namesOf(project, folder, home)
	var units []string
	for line := range strings.Lines(out) {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, fields[0]))
		if err != nil {
			continue // not made on this machine
		}
		if text := string(b); !strings.Contains(text, unitProject) && startsIt(text, home, names) {
			units = append(units, fields[0])
		}
	}
	return units, nil
}

// namesOf are the ways to write the project and its folder in a unit or a script.
func namesOf(project, folder, home string) []string {
	names := []string{project, folder}
	if real, err := filepath.EvalSymlinks(folder); err == nil {
		names = append(names, real)
	}
	for _, name := range names[1:] {
		if rest, ok := strings.CutPrefix(name, home+"/"); ok && home != "" {
			names = append(names, "~/"+rest, "$HOME/"+rest, "${HOME}/"+rest, "%h/"+rest)
		}
	}
	return names
}

var startsContainersRE = regexp.MustCompile(`podman|docker|compose|stack\.sh`)

// startsIt says whether a unit, or a script that it runs, names the server and does something with containers.
func startsIt(unit, home string, names []string) bool {
	texts := []string{unit}
	for line := range strings.Lines(unit) {
		if !strings.HasPrefix(line, "Exec") {
			continue
		}
		for _, path := range pathRE.FindAllString(line, -1) {
			path = strings.Replace(path, "%h", home, 1)
			if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
				continue
			}
			if b, err := os.ReadFile(path); err == nil {
				texts = append(texts, string(b))
			}
		}
	}
	// The name alone says little: "neronet" is a program of its own too, with units that have to stay.
	if !slices.ContainsFunc(texts, startsContainersRE.MatchString) {
		return false
	}
	return slices.ContainsFunc(names, func(name string) bool {
		whole := regexp.MustCompile(`(^|[^A-Za-z0-9_-])` + regexp.QuoteMeta(name) + `([^A-Za-z0-9_-]|$)`)
		return slices.ContainsFunc(texts, whole.MatchString)
	})
}
