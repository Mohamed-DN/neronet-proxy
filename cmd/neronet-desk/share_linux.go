package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/pkg/desk"
)

const (
	settled   = 5 * time.Second // a screen server that ends sooner did not work
	attempts  = 3
	unchanged = 5 * time.Second // the window is not replaced for something that passes
	tooSoon   = 3 * time.Second
)

// share is the whole of it for somebody who clicked an icon: it starts the screen server that this desktop needs, on a
// socket that only this account can reach, and keeps a window up that says who may ask. Closing the window ends it. What
// goes wrong is said in a window too.
func share(ctx context.Context, c desk.Config) error {
	words := c.Desk.(desk.Dialogs)
	err := shareScreen(ctx, c, words)
	if err != nil && ctx.Err() == nil {
		log.Print(err)
		words.Fail(ctx, err.Error())
		os.Exit(1)
	}
	return nil
}

func shareScreen(ctx context.Context, c desk.Config, words desk.Dialogs) error {
	session := os.Getenv("XDG_RUNTIME_DIR")
	if session == "" {
		return errors.New("XDG_RUNTIME_DIR is not set: start this in your desktop session, not as root")
	}
	dir := filepath.Join(session, "neronet-desk")
	if err := private(dir); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "lock"), os.O_CREATE|os.O_RDWR|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New(words.Say("This screen is shared already. Its window says with whom.",
			"Questo schermo è già condiviso. La sua finestra dice con chi."))
	}
	c.Screen = filepath.Join(dir, "screen.sock")
	command, missing := screenServer(os.Getenv, func(name string) bool { _, err := exec.LookPath(name); return err == nil }, c.Screen)
	if missing != "" {
		return fmt.Errorf(words.Say("To share this screen, %s has to be installed.", "Per condividere questo schermo va installato %s."), missing)
	}

	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	states := make(chan desk.State, 1)
	c.Watch = func(s desk.State) {
		select {
		case states <- s:
		case <-ctx.Done():
		}
	}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		cancel(keep(ctx, command, c.Screen))
	}()
	go func() { cancel(window(ctx, words, states)) }()
	err = desk.Run(ctx, c)
	cancel(nil)
	<-stopped
	if cause := context.Cause(ctx); err == nil && !errors.Is(cause, context.Canceled) {
		err = cause
	}
	return err
}

// private makes a directory that only this account can enter, or refuses one that somebody else could have prepared: whoever
// can enter it can use the screen.
func private(dir string) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if owner := info.Sys().(*syscall.Stat_t).Uid; !info.IsDir() || int(owner) != os.Getuid() || info.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("%s is not a directory that belongs to this account alone: remove it", dir)
	}
	return nil
}

// screenServer is the command that offers this desktop's screen on a socket and on no port, or the package to install.
func screenServer(env func(string) string, installed func(string) bool, socket string) (command []string, missing string) {
	x11vnc := []string{"x11vnc", "-norc", "-unixsock", socket, "-rfbport", "0", "-nopw", "-forever", "-shared", "-quiet"}
	wayvnc := []string{"wayvnc", "-C", "/dev/null", "-S", socket + ".control", "-u", socket}
	tigervnc := []string{"w0vncserver", "-rfbport", "-1", "-rfbunixpath", socket, "-SecurityTypes", "None"}
	if env("XDG_SESSION_TYPE") != "wayland" && env("WAYLAND_DISPLAY") == "" {
		if installed("x11vnc") {
			return x11vnc, ""
		}
		return nil, "x11vnc"
	}
	desktop := strings.ToUpper(env("XDG_CURRENT_DESKTOP"))
	if strings.Contains(desktop, "GNOME") || strings.Contains(desktop, "KDE") {
		// wayvnc cannot see the screen of these two.
		if installed("w0vncserver") {
			return tigervnc, ""
		}
		return nil, "TigerVNC 1.16 (w0vncserver)"
	}
	if installed("wayvnc") {
		return wayvnc, ""
	}
	if installed("w0vncserver") {
		return tigervnc, ""
	}
	return nil, "wayvnc"
}

// keep runs the screen server until ctx ends, again when it stops, and gives up on one that does not stay up. A nil error
// is never returned while ctx goes on.
func keep(ctx context.Context, command []string, socket string) error {
	// The child gets its signal when the thread that started it ends, so this one has to stay.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	defer os.Remove(socket)
	for failed := 0; ctx.Err() == nil; {
		_ = os.Remove(socket) // wayvnc does not start over one that was left behind
		cmd := exec.CommandContext(ctx, command[0], command[1:]...)
		cmd.Stderr = os.Stderr
		cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM}
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
		cmd.WaitDelay = settled
		started := time.Now()
		err := cmd.Run()
		if ctx.Err() != nil {
			break
		}
		if time.Since(started) > settled {
			failed = 0
			continue
		}
		if failed++; failed == attempts {
			return fmt.Errorf("%s does not work on this desktop: %v", command[0], err)
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
	return nil
}

// window shows how things stand and returns when the person closes it. A new window takes the keyboard from whoever is
// typing, so it is replaced only when what it says has changed for good, and never during a visit.
func window(ctx context.Context, words desk.Dialogs, states <-chan desk.State) error {
	type closed struct {
		err   error
		after time.Duration
	}
	var shown, next desk.State
	var since time.Time
	first, up := true, false
	hide := func() {}
	ended := make(chan closed)
	show := func() {
		showing, stop := context.WithCancel(ctx)
		hide, up = stop, true
		go func() {
			start := time.Now()
			err := words.Sharing(showing, shown)
			if err != nil && showing.Err() != nil {
				err = showing.Err()
			}
			select {
			case ended <- closed{err, time.Since(start)}:
			case <-ctx.Done():
			}
		}()
	}
	defer func() { hide() }()
	for {
		select {
		case <-ctx.Done():
			return nil
		case s := <-states:
			visited := s.Visited
			s.Visited = false
			if !up {
				// The first line comes before the node has answered: give it a moment.
				if since.IsZero() {
					since = time.Now()
				}
				if s.Connected && s.Open || time.Since(since) >= tooSoon {
					shown, next = s, s
					show()
				}
				continue
			}
			if !reflect.DeepEqual(s, next) {
				next, since = s, time.Now()
			}
			if !visited && !reflect.DeepEqual(next, shown) && time.Since(since) >= unchanged {
				hide()
				if c := <-ended; c.err == nil {
					return nil // closed at this very moment
				}
				shown, first = next, false
				show()
			}
		case c := <-ended:
			if c.err != nil {
				return c.err
			}
			if !first && c.after < tooSoon {
				show() // closed by a key that was meant for another window
				continue
			}
			return nil
		}
	}
}
