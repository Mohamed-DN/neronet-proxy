// Command neronet-entrance takes visitors from the internet who have a link to a page of a home, and hands them to the node
// beside it without being able to read what they send. See docs/adr/0092.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/sovereign/proxy/v4/pkg/entrance"
)

func main() {
	log.SetFlags(0)
	log.SetPrefix("neronet-entrance: ")
	listen, node, err := parse(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	at, err := (&net.ListenConfig{}).Listen(ctx, "tcp", listen)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("open on %s", at.Addr())
	if err := (&entrance.Entrance{Node: node, Logf: log.Printf}).Serve(ctx, at); err != nil {
		log.Fatal(err)
	}
}

func parse(args []string) (listen, node string, err error) {
	flags := flag.NewFlagSet("neronet-entrance", flag.ContinueOnError)
	flags.StringVar(&listen, "listen", ":443", "Address and TCP port to take visitors at")
	flags.StringVar(&node, "node", "/run/neronet-entrance/node.sock", "Socket of the node on this computer (its -entrance-socket). The directory must keep everybody else out")
	if err := flags.Parse(args); err != nil {
		return "", "", err
	}
	switch {
	case flags.NArg() > 0:
		return "", "", fmt.Errorf("%q is not an option", flags.Arg(0))
	case !filepath.IsAbs(node):
		return "", "", errors.New("-node has to be an absolute path")
	}
	return listen, node, nil
}
