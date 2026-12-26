package serversetup

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"golang.org/x/mod/semver"
)

// Project is the name of everything the server owns in the container engine. Not "neronet": a server somebody
// started from the repository may have that one, and the two must never touch each other's data.
const Project = "neronet-server"

// minCompose is the first Compose with `!reset` and `!override`.
const minCompose = "v2.24.4"

// Engine runs the container engine of the machine.
type Engine interface {
	// Check says what keeps the engine from being used, as a *Problem, or nil.
	Check(ctx context.Context) error
	// Compose runs one Compose command in dir on these files and returns what it printed.
	Compose(ctx context.Context, dir string, files []string, pipes Pipes, args ...string) (string, error)
	// Holds says whether the engine has containers, also stopped ones, or data under the server's name, and the
	// folders the containers were started from.
	Holds(ctx context.Context) (bool, []string, error)
	// Run runs one command of the engine itself and returns what it printed.
	Run(ctx context.Context, pipes Pipes, args ...string) (string, error)
	// Podman says whether the engine is Podman, also behind the docker command.
	Podman(ctx context.Context) (bool, error)
	// Project is the name of everything the server owns in the engine.
	Project() string
	// Named is the same engine, with Compose commands about the containers of that name.
	Named(project string) Engine
}

// Pipes are what a command reads and where its output goes. Without Out, the output is part of what Compose returns.
type Pipes struct {
	In  io.Reader
	Out io.Writer
}

// commandLine is the Engine that runs docker, or podman where there is no docker.
type commandLine struct{ project string }

// FindEngine is the engine of this machine. Everything the server owns there is under the name project.
func FindEngine(project string) Engine { return commandLine{project} }

// dockerPlaces are where Docker's installers put the command, besides the PATH. A program that was already open does
// not get the PATH an installer changes, and the guide is open while somebody installs Docker because it said so.
func dockerPlaces() []string {
	switch runtime.GOOS {
	case "windows":
		return []string{filepath.Join(os.Getenv("ProgramFiles"), "Docker", "Docker", "resources", "bin", "docker.exe")}
	case "darwin":
		places := []string{"/usr/local/bin/docker", "/Applications/Docker.app/Contents/Resources/bin/docker"}
		if home, err := os.UserHomeDir(); err == nil {
			places = append(places, filepath.Join(home, ".docker", "bin", "docker"))
		}
		return places
	}
	return nil
}

// program looks for the engine each time, so that one installed meanwhile is found. Empty when there is none.
func (commandLine) program() string {
	if path, err := exec.LookPath("docker"); err == nil {
		return path
	}
	for _, place := range dockerPlaces() {
		if path, err := exec.LookPath(place); err == nil {
			return path
		}
	}
	if path, err := exec.LookPath("podman"); err == nil {
		return path
	}
	return ""
}

func (c commandLine) Check(ctx context.Context) error {
	if c.program() == "" {
		return &Problem{Code: "no_engine"}
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if out, err := c.run(ctx, "", Pipes{}, "version", "--format", "{{.Server.Version}}"); err != nil {
		if strings.Contains(strings.ToLower(out), "permission denied") {
			return &Problem{Code: "engine_denied"}
		}
		return &Problem{Code: "engine_stopped", Detail: lastLine(out)}
	}
	// Docker on Windows can run Windows programs instead, and then none of the server's.
	if out, err := c.run(ctx, "", Pipes{}, "version", "--format", "{{.Server.Os}}"); err == nil && lastLine(out) == "windows" {
		return &Problem{Code: "windows_containers"}
	}
	out, err := c.run(ctx, "", Pipes{}, "compose", "version", "--short")
	if err != nil {
		return &Problem{Code: "no_compose"}
	}
	v := "v" + strings.TrimPrefix(lastLine(out), "v")
	if semver.IsValid(v) && semver.Compare(v, minCompose) < 0 {
		return &Problem{Code: "old_compose", Detail: v}
	}
	return nil
}

func (c commandLine) Project() string { return c.project }

func (c commandLine) Named(project string) Engine { return commandLine{project} }

func (c commandLine) Run(ctx context.Context, pipes Pipes, args ...string) (string, error) {
	return c.run(ctx, "", pipes, args...)
}

func (c commandLine) Podman(ctx context.Context) (bool, error) {
	if strings.TrimSuffix(filepath.Base(c.program()), ".exe") == "podman" {
		return true, nil
	}
	out, err := c.run(ctx, "", Pipes{}, "version", "--format", "{{range .Server.Components}}{{.Name}} {{end}}")
	if err != nil {
		return false, &failure{err: err, output: out}
	}
	return strings.Contains(out, "Podman"), nil
}

func (c commandLine) Compose(ctx context.Context, dir string, files []string, pipes Pipes, args ...string) (string, error) {
	all := []string{"compose", "--project-name", c.project, "--ansi", "never", "--env-file", envFile}
	for _, f := range files {
		all = append(all, "--file", f)
	}
	return c.run(ctx, dir, pipes, append(all, args...)...)
}

func (c commandLine) Holds(ctx context.Context) (bool, []string, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	lines := func(args ...string) ([]string, error) {
		var printed bytes.Buffer
		said, err := c.run(ctx, "", Pipes{Out: &printed}, args...)
		if err != nil {
			return nil, &failure{err: err, output: said}
		}
		return strings.FieldsFunc(printed.String(), func(r rune) bool { return r == '\n' || r == '\r' }), nil
	}
	var volumes, containers []string
	for _, project := range []string{c.project, c.project + secondly} {
		ours := "label=com.docker.compose.project=" + project
		v, err := lines("volume", "ls", "--quiet", "--filter", ours)
		if err != nil {
			return false, nil, err
		}
		found, err := lines("ps", "--all", "--quiet", "--filter", ours)
		if err != nil {
			return false, nil, err
		}
		volumes, containers = append(volumes, v...), append(containers, found...)
	}
	if len(containers) == 0 {
		return len(volumes) > 0, nil, nil
	}
	folders, err := lines(append([]string{"inspect", "--type", "container", "--format", `{{index .Config.Labels "com.docker.compose.project.working_dir"}}`}, containers...)...)
	slices.Sort(folders)
	return true, slices.Compact(folders), err
}

func (c commandLine) run(ctx context.Context, dir string, pipes Pipes, args ...string) (string, error) {
	program := c.program()
	if program == "" {
		return "", &Problem{Code: "no_engine"}
	}
	cmd := exec.CommandContext(ctx, program, args...)
	cmd.Dir = dir
	cmd.Stdin = pipes.In
	cmd.Env = withPath(cleanEnv(os.Environ()), filepath.Dir(program))
	cmd.WaitDelay = 5 * time.Second
	hideWindow(cmd)
	out := &tail{max: 256 << 10}
	cmd.Stdout, cmd.Stderr = out, out
	if pipes.Out != nil {
		cmd.Stdout = pipes.Out
	}
	err := cmd.Run()
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return out.String(), err
}

// cleanEnv leaves out what would win over the server's own .env.
func cleanEnv(env []string) []string {
	kept := env[:0:0]
	for _, e := range env {
		if name := strings.ToUpper(e); !strings.HasPrefix(name, "NERONET_") && !strings.HasPrefix(name, "SOVEREIGN_") &&
			!strings.HasPrefix(name, "POSTGRES_") && !strings.HasPrefix(name, "COMPOSE_") && !strings.HasPrefix(name, "RESTIC_") {
			kept = append(kept, e)
		}
	}
	return kept
}

// withPath adds dir to the PATH: Docker looks there for the helpers it keeps beside itself, such as the one for
// registry credentials.
func withPath(env []string, dir string) []string {
	for i, e := range env {
		if name, value, _ := strings.Cut(e, "="); strings.EqualFold(name, "PATH") {
			env[i] = name + "=" + value + string(os.PathListSeparator) + dir
			return env
		}
	}
	return append(env, "PATH="+dir)
}

// tail keeps the last part of what a command prints.
type tail struct {
	buf bytes.Buffer
	max int
}

func (t *tail) Write(p []byte) (int, error) {
	t.buf.Write(p)
	if over := t.buf.Len() - t.max; over > 0 {
		t.buf.Next(over)
	}
	return len(p), nil
}

func (t *tail) String() string { return t.buf.String() }

func lastLine(s string) string {
	s = strings.TrimSpace(s)
	return strings.TrimSpace(s[strings.LastIndexByte(s, '\n')+1:])
}

var errNoAnswer = errors.New("the server gave no answer")
