// Command wgecho is a stock WireGuard gateway for scripts/ci/android-app-e2e.sh, with nothing of NeroNet in it. It has
// one peer, whose profile (a wg-quick file) it writes, and answers TCP inside the tunnel like a mesh node's overlay
// echo: the first byte is a mode, what follows comes back. It needs no rights: the inside is a user-space network.
//
//	wgecho -endpoint 10.0.2.2:51877 -profile client.conf
package main

import (
	"bufio"
	"encoding/base64"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/netip"
	"os"

	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

const (
	gatewayAddr = "10.77.0.1"
	clientAddr  = "10.77.0.2"
)

func main() {
	endpoint := flag.String("endpoint", "", "host:port at which the client reaches this gateway")
	profile := flag.String("profile", "", "file the client's profile is written to")
	echoPort := flag.Int("echo-port", 9999, "TCP port of the echo inside the tunnel")
	flag.Parse()
	if err := run(*endpoint, *profile, *echoPort); err != nil {
		log.Fatal(err)
	}
}

func run(endpoint, profile string, echoPort int) error {
	_, port, err := net.SplitHostPort(endpoint)
	if err != nil {
		return err
	}
	gateway, err := crypto.GenerateKeypair()
	if err != nil {
		return err
	}
	client, err := crypto.GenerateKeypair()
	if err != nil {
		return err
	}
	dev, inside, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr(gatewayAddr)}, nil, 1280)
	if err != nil {
		return err
	}
	wg := device.NewDevice(dev, conn.NewDefaultBind(), device.NewLogger(device.LogLevelVerbose, ""))
	defer wg.Close()
	if err := wg.IpcSet(fmt.Sprintf("private_key=%x\nlisten_port=%s\npublic_key=%x\nallowed_ip=%s/32\n",
		gateway.PrivateKey[:], port, client.PublicKey[:], clientAddr)); err != nil {
		return err
	}
	if err := wg.Up(); err != nil {
		return err
	}
	ln, err := inside.ListenTCP(&net.TCPAddr{Port: echoPort})
	if err != nil {
		return err
	}
	b64 := base64.StdEncoding.EncodeToString
	text := fmt.Sprintf("[Interface]\nPrivateKey = %s\nAddress = %s/32\n\n[Peer]\nPublicKey = %s\nAllowedIPs = %s/32\nEndpoint = %s\n",
		b64(client.PrivateKey[:]), clientAddr, b64(gateway.PublicKey[:]), gatewayAddr, endpoint)
	if err := os.WriteFile(profile, []byte(text), 0o600); err != nil {
		return err
	}
	log.Printf("the gateway listens on UDP %s, echo at %s:%d", port, gatewayAddr, echoPort)
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go func() {
			defer c.Close()
			r := bufio.NewReader(c)
			if _, err := r.ReadByte(); err == nil {
				_, _ = io.Copy(c, r)
			}
		}()
	}
}
