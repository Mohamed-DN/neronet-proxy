package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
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
