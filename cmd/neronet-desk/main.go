// Command neronet-desk shares this computer's screen with chosen people of the mesh, in their browser.
// See docs/en/remote-desktop.md and docs/adr/0057-remote-desktop.md.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/sovereign/proxy/v4/pkg/desk"
)

func main() {
	log.SetFlags(0)
	log.SetPrefix("neronet-desk: ")
	config, err := parse(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	run := desk.Run
	if config.Screen == "" {
		run = share
	}
	if err := run(ctx, config); err != nil {
		log.Fatal(err)
	}
}

func parse(args []string) (desk.Config, error) {
	c := desk.Config{People: make(map[string]desk.Person), Record: os.Stdout, Logf: log.Printf}
	flags := flag.NewFlagSet("neronet-desk", flag.ContinueOnError)
	flags.StringVar(&c.Interface, "interface", "nero0", "The overlay interface of the node")
	port := flags.Uint("port", 7610, "The port to open on the overlay address")
	flags.StringVar(&c.Whois, "whois-socket", "", "The socket on which the node says who is calling (its -whois-socket); empty looks for the one of NeroNet's app and then for /run/neronet/whois.sock")
	flags.StringVar(&c.Screen, "screen", "", "A screen server that runs on this computer already: 127.0.0.1:5900, or the path of a unix socket. Empty starts one, and shows a window that says who may ask and stops the sharing")
	password := flags.String("password-file", "", "File with the screen server's password; empty when it has none")
	flags.BoolVar(&c.WatchOnly, "watch-only", false, "Let nobody use the keyboard and the mouse")
	flags.Func("name", "A name of this computer that people type in the browser instead of its address; may be repeated", func(v string) error {
		c.Names = append(c.Names, v)
		return nil
	})
	person := func(free bool) func(string) error {
		return func(v string) error {
			id, name, ok := strings.Cut(v, "=")
			if !ok || id == "" || strings.TrimSpace(name) == "" {
				return errors.New("write it as account-id=Name")
			}
			if _, twice := c.People[id]; twice {
				return fmt.Errorf("%s is named twice", id)
			}
			c.People[id] = desk.Person{Name: name, Free: free}
			return nil
		}
	}
	flags.StringVar(&c.Owners, "owner-devices", "", "File in which those devices are remembered; empty takes neronet-desk/owner-devices.json in $XDG_STATE_HOME or ~/.local/state")
	flags.Func("ask", "account-id=Name of a person who may come in when somebody at the screen says yes, besides those named in the console; may be repeated", person(false))
	flags.Func("owner", "account-id=Name of a person to whom this computer belongs: each of their devices comes in without the question once it had a yes here; may be repeated", person(true))
	if err := flags.Parse(args); err != nil {
		return c, err
	}
	if flags.NArg() > 0 {
		return c, fmt.Errorf("unexpected argument %q", flags.Arg(0))
	}
	if *port == 0 || *port > 65535 {
		return c, fmt.Errorf("%d is not a port", *port)
	}
	c.Port = uint16(*port)
	if c.Screen == "" && *password != "" {
		return c, errors.New("-password-file is for a screen server of your own: give -screen as well")
	}
	if c.Owners == "" {
		state := os.Getenv("XDG_STATE_HOME")
		if home, err := os.UserHomeDir(); state == "" && err == nil {
			state = filepath.Join(home, ".local", "state")
		}
		if state != "" {
			c.Owners = filepath.Join(state, "neronet-desk", "owner-devices.json")
		}
	}
	if c.Whois == "" {
		// The service of the app runs for one person, and gives this socket to that person (cmd/neronet-appd).
		c.Whois = fmt.Sprintf("/run/neronet/whois-%d.sock", os.Getuid())
		if _, err := os.Stat(c.Whois); err != nil {
			c.Whois = "/run/neronet/whois.sock"
		}
	}
	if *password != "" {
		info, err := os.Stat(*password)
		if err != nil {
			return c, err
		}
		if info.Mode().Perm()&0o077 != 0 {
			return c, fmt.Errorf("other accounts of this computer can read %s: chmod 600 it first", *password)
		}
		text, err := os.ReadFile(*password)
		if err != nil {
			return c, err
		}
		if c.Password = strings.TrimRight(string(text), "\r\n"); c.Password == "" {
			return c, fmt.Errorf("%s is empty", *password)
		}
	}
	lang := os.Getenv("LC_ALL")
	if lang == "" {
		lang = os.Getenv("LC_MESSAGES")
	}
	if lang == "" {
		lang = os.Getenv("LANG")
	}
	c.Desk = desk.Dialogs{Italian: strings.HasPrefix(lang, "it")}
	return c, nil
}
