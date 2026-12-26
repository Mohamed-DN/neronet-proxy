//go:build windows

// neronet-appd on Windows is the NeroNet app's service (ADR 0040): the core of pkg/clientcore with its
// local API on a named pipe that only the installation's user and SYSTEM can open, and the node agent's
// own tunnel on a Wintun adapter. neronet-appctl drives it over the pipe.
//
//	neronet-appd install -control-url URL [flags]   register the service (elevated; the installing user owns it)
//	neronet-appd uninstall [-keep-filters] [-purge-state]   stop and remove it (and the kill switch filters, and the state if asked)
//	neronet-appd start | stop
//	neronet-appd run [flags]                        in this console, until Ctrl+C (an elevated console for -dataplane tun)
//
// The service is started by the Service Control Manager with the flags `install` stored.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"

	"golang.org/x/sys/windows/svc"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/config"
	"github.com/sovereign/proxy/v4/pkg/statedir"
)

const (
	serviceName        = "NeroNetApp"
	serviceDisplayName = "NeroNet App"
	serviceDescription = "NeroNet app: signs this computer in to a NeroNet network and carries its mesh traffic"
)

// winFlags are the flags only Windows has.
type winFlags struct {
	ownerSID   *string
	pipe       *string
	unsafePath *bool
	resume     *bool
}

func newFlags(name string) (*flag.FlagSet, *common, *winFlags) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	programData := os.Getenv("ProgramData")
	if programData == "" {
		programData = `C:\ProgramData`
	}
	c := bindCommon(fs, filepath.Join(programData, "NeroNet", "app"), "tun", "")
	w := &winFlags{
		ownerSID:   config.BindStringFlag(fs, "owner-sid", "NERONET_APP_OWNER_SID", "", "SID of the user the installation belongs to; only that user and SYSTEM may control it. Default: the user running this command (install, run)"),
		pipe:       config.BindStringFlag(fs, "pipe", "NERONET_APP_PIPE", clientcore.PipeName, "Named pipe of the local API"),
		unsafePath: config.BindBoolFlag(fs, "allow-any-install-path", "NERONET_APP_ALLOW_ANY_INSTALL_PATH", false, "install: do not require the program to be under Program Files (a service runs as SYSTEM: a directory that others can write is a way to SYSTEM)"),
		resume:     config.BindBoolFlag(fs, "resume", "NERONET_APP_RESUME", true, "Bring the tunnel up again at start if it was up when the service last stopped (not after the person's own disconnect)"),
	}
	return fs, c, w
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: neronet-appd install -control-url URL [flags] | uninstall [-keep-filters] [-purge-state] | start | stop | run [flags]")
	os.Exit(2)
}

func main() {
	isService, err := svc.IsWindowsService()
	if err != nil {
		log.Fatalf("neronet-appd: cannot tell whether this is a service: %v", err)
	}
	if isService {
		if err := svc.Run(serviceName, &handler{}); err != nil {
			log.Fatalf("neronet-appd: service: %v", err)
		}
		return
	}
	if len(os.Args) < 2 {
		usage()
	}
	switch os.Args[1] {
	case "install":
		err = install(os.Args[2:])
	case "uninstall":
		err = uninstall(os.Args[2:])
	case "start":
		err = startService()
	case "stop":
		err = stopService()
	case "run":
		err = runForeground(os.Args[2:])
	default:
		usage()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "neronet-appd: %v\n", err)
		os.Exit(1)
	}
}

// running is a started core: its tunnel and its API.
type running struct {
	serve  func(ctx context.Context) error
	core   *clientcore.Core
	tunnel *clientcore.MeshTunnel
}

func setup(args []string) (*running, error) {
	fs, c, w := newFlags("neronet-appd")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	owner := *w.ownerSID
	if owner == "" {
		var err error
		if owner, err = clientcore.CurrentUserSID(); err != nil {
			return nil, fmt.Errorf("cannot tell whose installation this is: %w", err)
		}
	}
	// Refuse a bad owner now, with the reason, rather than after the tunnel is up.
	if _, err := clientcore.PipeSDDL(owner); err != nil {
		return nil, err
	}
	if err := statedir.Protect(*c.stateDir); err != nil {
		return nil, err
	}
	core, tunnel, err := c.build()
	if err != nil {
		return nil, err
	}
	if *w.resume {
		core.EnableResume()
	}
	tr := clientcore.PipeTransport{Name: *w.pipe, OwnerSID: owner}
	return &running{core: core, tunnel: tunnel, serve: func(ctx context.Context) error {
		go core.Run(ctx)
		go core.Resume(ctx)
		return clientcore.NewServer(core, tr).Serve(ctx)
	}}, nil
}

func runForeground(args []string) error {
	r, err := setup(args)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	log.Printf("neronet-appd: serving the local API on the named pipe")
	err = r.serve(ctx)
	_ = r.tunnel.Down(context.Background())
	return err
}
