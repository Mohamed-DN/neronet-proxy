package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/desk"
)

func TestScreenServerFitsTheDesktop(t *testing.T) {
	for name, c := range map[string]struct {
		env       map[string]string
		installed string
		want      string // the program, or "install " and what is missing
	}{
		"X11":                    {map[string]string{"XDG_SESSION_TYPE": "x11"}, "x11vnc wayvnc", "x11vnc"},
		"X11 without it":         {map[string]string{"XDG_SESSION_TYPE": "x11"}, "wayvnc", "install x11vnc"},
		"Sway":                   {map[string]string{"XDG_SESSION_TYPE": "wayland", "XDG_CURRENT_DESKTOP": "sway"}, "x11vnc wayvnc w0vncserver", "wayvnc"},
		"a display and no type":  {map[string]string{"WAYLAND_DISPLAY": "wayland-1"}, "x11vnc wayvnc", "wayvnc"},
		"Sway with TigerVNC":     {map[string]string{"XDG_SESSION_TYPE": "wayland"}, "w0vncserver", "w0vncserver"},
		"GNOME as Ubuntu has it": {map[string]string{"XDG_SESSION_TYPE": "wayland", "XDG_CURRENT_DESKTOP": "ubuntu:GNOME"}, "x11vnc wayvnc w0vncserver", "w0vncserver"},
		"KDE without TigerVNC":   {map[string]string{"XDG_SESSION_TYPE": "wayland", "XDG_CURRENT_DESKTOP": "KDE"}, "x11vnc wayvnc", "install TigerVNC 1.16 (w0vncserver)"},
	} {
		command, missing := screenServer(func(k string) string { return c.env[k] },
			func(p string) bool { return slices.Contains(strings.Fields(c.installed), p) }, "/run/s")
		got := "install " + missing
		if missing == "" {
			got = command[0]
			if !slices.Contains(command, "/run/s") {
				t.Errorf("%s: %v does not use the socket", name, command)
			}
		}
		if got != c.want {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
}

func TestKeep(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "s")
	if err := keep(context.Background(), []string{"false"}, socket); err == nil || !strings.Contains(err.Error(), "false does not work") {
		t.Fatalf("a program that never stays up: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- keep(ctx, []string{"sh", "-c", `touch "$0"; exec sleep 60`, socket}, socket) }()
	for range 100 {
		if _, err := os.Stat(socket); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the screen server was not stopped")
	}
	if _, err := os.Stat(socket); err == nil {
		t.Error("the socket was left behind")
	}
}

func TestPrivate(t *testing.T) {
	dir := t.TempDir()
	mine := filepath.Join(dir, "mine")
	for range 2 {
		if err := private(mine); err != nil {
			t.Fatal(err)
		}
	}
	open := filepath.Join(dir, "open")
	link := filepath.Join(dir, "link")
	file := filepath.Join(dir, "file")
	if err := errors.Join(os.Mkdir(open, 0o700), os.Chmod(open, 0o750), os.Symlink(mine, link), os.WriteFile(file, nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	bad := []string{open, link, file}
	if os.Getuid() == 0 {
		other := filepath.Join(dir, "other")
		if err := errors.Join(os.Mkdir(other, 0o700), os.Chown(other, 4242, 4242)); err != nil {
			t.Fatal(err)
		}
		bad = append(bad, other)
	}
	for _, path := range bad {
		if private(path) == nil {
			t.Errorf("%s was accepted", path)
		}
	}
}

// fakeZenity puts a program in zenity's place that writes down what it was told to say.
func fakeZenity(t *testing.T, script string) (said func() string) {
	t.Helper()
	dir := t.TempDir()
	log := filepath.Join(dir, "log")
	text := "#!/bin/sh\necho \"$@\" >>" + log + "\n" + script + "\n"
	if err := os.WriteFile(filepath.Join(dir, "zenity"), []byte(text), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return func() string { raw, _ := os.ReadFile(log); return string(raw) }
}

func TestWindowSaysWhenThePortIsNotOpen(t *testing.T) {
	said := fakeZenity(t, "exec sleep 60")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	states := make(chan desk.State)
	go func() { _ = window(ctx, desk.Dialogs{}, states) }()
	for start := time.Now(); time.Since(start) < tooSoon+time.Second && said() == ""; time.Sleep(50 * time.Millisecond) {
		states <- desk.State{Connected: true, Ask: []string{"Anna"}}
	}
	time.Sleep(200 * time.Millisecond)
	if got := said(); !strings.Contains(got, "could not be opened") || strings.Contains(got, "can be seen through") {
		t.Errorf("%q", got)
	}
}

// The window goes when what it says is no longer true. A stop at that moment is still a stop.
func TestStopWhileTheWindowIsReplaced(t *testing.T) {
	fakeZenity(t, `trap 'exit 0' TERM INT; while :; do sleep 0.05; done`) // answers with a yes as it is taken away
	states := make(chan desk.State)
	done := make(chan error, 1)
	dialogs := desk.Dialogs{}
	go func() { done <- window(context.Background(), dialogs, states) }()
	for start := time.Now(); time.Since(start) < 2*unchanged; time.Sleep(50 * time.Millisecond) {
		s := desk.State{Connected: true, Open: true}
		if time.Since(start) > time.Second {
			s.Ask = []string{"Anna"}
		}
		select {
		case states <- s:
		case err := <-done:
			if err != nil {
				t.Fatal(err)
			}
			return
		}
	}
	t.Fatal("the stop was lost")
}
