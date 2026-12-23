//go:build linux

// neronet-appd is the NeroNet app's service on Linux, headless: the core of ADR 0040 (pkg/clientcore) with a
// local API on a private unix socket and the node agent's own tunnel (pkg/meshnode). An interface, or
// neronet-appctl, drives it over that socket; nothing else listens.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/config"
)

func main() {
	// Not from the folder it is started in: this runs as root, and that folder may belong to anybody.
	_ = config.LoadDotEnv("/etc/sovereign/sovereign.env", "/opt/sovereign/config/node.env")
	c := bindCommon(flag.CommandLine, "/var/lib/neronet-app", "netstack", "127.0.0.1:1080")
	runDir := config.BindStringFlag(flag.CommandLine, "run-dir", "NERONET_APP_RUN_DIR", "/run/neronet", "Existing directory, owned by this user and not writable by others, that holds the owner socket directory")
	ownerUID := config.BindIntFlag(flag.CommandLine, "owner-uid", "NERONET_APP_OWNER_UID", -1, "The user the installation belongs to; only that user may control it. Default: the user running this service")
	admitRoot := config.BindBoolFlag(flag.CommandLine, "admit-root", "NERONET_APP_ADMIT_ROOT", false, "Also admit root to the local API")
	flag.Parse()

	if *c.dataplane == "tun" {
		// Before any socket is opened: the kill switch tells the service's traffic by this mark.
		clientcore.MarkServiceSockets()
	}
	owner := uint32(os.Geteuid())
	if *ownerUID >= 0 {
		owner = uint32(*ownerUID)
	}
	if *c.dataplane == "tun" {
		// Beside the owner's directory and not in it: root makes this file, so nobody else may be able to swap the way to it.
		c.whoisSocket, c.whoisUID = filepath.Join(*runDir, fmt.Sprintf("whois-%d.sock", owner)), int(owner)
	}
	core, tunnel, err := c.build()
	if err != nil {
		log.Fatalf("neronet-appd: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go core.Run(ctx)
	tr := clientcore.UnixTransport{RunDir: *runDir, OwnerUID: owner, AdmitRoot: *admitRoot}
	log.Printf("neronet-appd: local API on %s for uid %d", tr.SocketPath(), owner)
	if err := clientcore.NewServer(core, tr).Serve(ctx); err != nil {
		log.Fatalf("neronet-appd: %v", err)
	}
	_ = tunnel.Down(context.Background())
}
