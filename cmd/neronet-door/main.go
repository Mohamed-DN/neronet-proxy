// Command neronet-door opens the web pages of a network over https under names of their own.
// See docs/adr/0064-https-door.md.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/pkg/door"
)

type options struct {
	files  door.Files
	config door.Config
	socket string
}

func main() {
	log.SetFlags(0)
	log.SetPrefix("neronet-door: ")
	o, err := parse(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, o); err != nil {
		log.Fatal(err)
	}
}

func parse(args []string) (*options, error) {
	o := &options{}
	o.files.Logf, o.config.Logf = log.Printf, log.Printf
	flags := flag.NewFlagSet("neronet-door", flag.ContinueOnError)
	flags.StringVar(&o.socket, "socket", "/run/neronet-door/door.sock", "Where the node brings connections. The directory must keep everybody else out")
	flags.StringVar(&o.files.Certificate, "certificate", "", "File with the certificate and its chain, for all the names (PEM)")
	flags.StringVar(&o.files.Key, "key", "", "File with the certificate's private key (PEM)")
	flags.StringVar(&o.files.Services, "services", "", "File with the list of pages (JSON)")
	flags.IntVar(&o.config.NodeUID, "node-uid", -1, "The user id the node runs as; nobody else may bring a connection")
	flags.Func("closed", "A program of NeroNet that no page may lead to, as address:port, or address:0 for all of that address; may be repeated", func(v string) error {
		at, err := netip.ParseAddrPort(v)
		o.config.Closed = append(o.config.Closed, at)
		return err
	})
	if err := flags.Parse(args); err != nil {
		return nil, err
	}
	switch {
	case flags.NArg() > 0:
		return nil, fmt.Errorf("%q is not an option", flags.Arg(0))
	case o.files.Certificate == "" || o.files.Key == "" || o.files.Services == "" || o.socket == "":
		return nil, errors.New("the door needs -certificate, -key and -services")
	case o.config.NodeUID < 0:
		return nil, errors.New("the door needs -node-uid: the user id the node runs as")
	}
	return o, nil
}

func run(ctx context.Context, o *options) error {
	o.config.Certificate = o.files.Get
	d := door.New(o.config)
	if err := o.files.Load(d); err != nil {
		return err
	}
	from, err := listen(o.socket)
	if err != nil {
		return err
	}
	go o.files.Follow(ctx, d, 5*time.Second)
	go d.Watch(ctx)
	log.Printf("open on %s", o.socket)
	return d.Serve(ctx, from)
}

// listen takes the place of a socket that a door before this one left behind, and of nothing else.
func listen(path string) (net.Listener, error) {
	if is, err := os.Lstat(path); err == nil {
		if is.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("%s is there already and is no socket", path)
		}
		if c, err := net.Dial("unix", path); err == nil {
			_ = c.Close()
			return nil, fmt.Errorf("another door is open on %s", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	// The group is the one of the directory, which the node shares.
	if err := os.Chmod(path, 0o660); err != nil { //nolint:gosec // the node writes to it
		_ = l.Close()
		return nil, err
	}
	return l, nil
}
