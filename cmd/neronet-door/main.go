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
	"os/user"
	"path/filepath"
	"strconv"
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
	flags.StringVar(&o.files.Own, "certificates", "", "Directory of the door alone, in place of the two above. With fullchain.pem and privkey.pem in it the door uses those; without, it makes its own key there and gets the certificate through NeroNet")
	flags.StringVar(&o.files.Services, "services", "", "File with the list of pages (JSON)")
	o.config.NodeUID = -1
	flags.Func("node-uid", "The user the node runs as, by number or name; nobody else may bring a connection", func(v string) (err error) {
		o.config.NodeUID, err = userID(v)
		return err
	})
	flags.Func("closed", "A program of NeroNet that no page may lead to, as address:port, or address:0 for all of that address; may be repeated", func(v string) error {
		at, err := netip.ParseAddrPort(v)
		o.config.Closed = append(o.config.Closed, at)
		return err
	})
	if err := flags.Parse(args); err != nil {
		return nil, err
	}
	if o.files.Own != "" && (o.files.Certificate != "" || o.files.Key != "") {
		return nil, errors.New("-certificates takes the place of -certificate and -key")
	}
	if o.files.Services != "" {
		o.files.Links = filepath.Join(filepath.Dir(o.files.Services), door.LinksFile)
	}
	if own := o.files.Own; own != "" {
		o.config.Sessions = own
		// Files somebody put there come first, whatever else is in it.
		if _, err := os.Stat(filepath.Join(own, "fullchain.pem")); err == nil {
			o.files.Own, o.files.Certificate, o.files.Key = "", filepath.Join(own, "fullchain.pem"), filepath.Join(own, "privkey.pem")
		}
		o.files.Offers = filepath.Join(filepath.Dir(o.files.Services), door.OffersFile)
	}
	switch {
	case flags.NArg() > 0:
		return nil, fmt.Errorf("%q is not an option", flags.Arg(0))
	case o.files.Own == "" && (o.files.Certificate == "" || o.files.Key == "") || o.files.Services == "" || o.socket == "":
		return nil, errors.New("the door needs -services, and -certificates or both -certificate and -key")
	case o.config.NodeUID < 0:
		return nil, errors.New("the door needs -node-uid: the user id the node runs as")
	}
	return o, nil
}

func userID(v string) (int, error) {
	if id, err := strconv.Atoi(v); err == nil {
		return id, nil
	}
	u, err := user.Lookup(v)
	if err != nil {
		return -1, err
	}
	return strconv.Atoi(u.Uid)
}

func run(ctx context.Context, o *options) error {
	o.config.Certificate, o.config.Request = o.files.Get, o.files.Request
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
