package meshnode

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

// A node in a container of its own network sees no card of the home, and what it sends to everybody stays in there. So a
// second container with the network of the computer does these two things for it, over a socket that only the two share
// (docker-compose.gateway-wake.yml). It keeps nothing and opens no port.
//
// One question for each connection, in one line: "card <address>" is answered with the card or an empty line, and
// "wake <address> <card>" with "ok" or an empty line.

const (
	// LANWakeCommand is the first argument that makes sovereign-node this helper.
	LANWakeCommand = "wake-helper"

	wakeHelperTime = 2 * time.Second
)

// useHelper has the helper behind a socket look for cards and send the packets.
func (w *lanWaker) useHelper(socket string) {
	ask := func(question string) (string, error) {
		c, err := net.DialTimeout("unix", socket, wakeHelperTime)
		if err != nil {
			return "", err
		}
		defer func() { _ = c.Close() }()
		_ = c.SetDeadline(time.Now().Add(wakeHelperTime))
		if _, err := fmt.Fprintln(c, question); err != nil {
			return "", err
		}
		answer, err := bufio.NewReaderSize(c, 64).ReadString('\n')
		return strings.TrimSpace(answer), err
	}
	w.card = func(host netip.Addr) net.HardwareAddr {
		answer, err := ask("card " + host.String())
		if err != nil {
			return nil
		}
		card, _ := net.ParseMAC(answer)
		return card
	}
	w.send = func(card net.HardwareAddr, host netip.Addr) error {
		answer, err := ask("wake " + host.String() + " " + card.String())
		if err == nil && answer != "ok" {
			err = errors.New("the helper refused, its log says why")
		}
		return err
	}
}

// RunWakeHelper answers a node until the program is told to stop.
func RunWakeHelper(args []string) error {
	flags := flag.NewFlagSet(LANWakeCommand, flag.ContinueOnError)
	socket := flags.String("socket", "/run/neronet-wake/wake.sock", "unix socket on which the node asks")
	if err := flags.Parse(args); err != nil {
		return err
	}
	networks, err := LANNetworksFromEnv()
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	return serveWaking(ctx, *socket, networks, neighbour, sendWake)
}

func serveWaking(ctx context.Context, socket string, networks []netip.Prefix, card func(netip.Addr) net.HardwareAddr, send func(net.HardwareAddr, netip.Addr) error) error {
	if len(networks) == 0 {
		log.Print("[WAKE] No home network is named in SOVEREIGN_LAN_NETWORKS, nothing is woken")
	}
	if err := os.MkdirAll(filepath.Dir(socket), 0o700); err != nil {
		return err
	}
	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ln, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	if err := os.Chmod(socket, 0o600); err != nil {
		_ = ln.Close()
		return err
	}
	defer context.AfterFunc(ctx, func() { _ = ln.Close() })()
	busy := make(chan struct{}, 16)
	for {
		c, err := ln.Accept()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
		busy <- struct{}{}
		go func() {
			defer func() { _ = c.Close(); <-busy }()
			_ = c.SetDeadline(time.Now().Add(wakeHelperTime))
			line, err := bufio.NewReaderSize(c, 128).ReadSlice('\n')
			if err != nil {
				return
			}
			_, _ = fmt.Fprintln(c, answerWaking(string(line), networks, card, send))
		}()
	}
}

func answerWaking(line string, networks []netip.Prefix, card func(netip.Addr) net.HardwareAddr, send func(net.HardwareAddr, netip.Addr) error) string {
	words := strings.Fields(line)
	if len(words) < 2 {
		return ""
	}
	host, err := netip.ParseAddr(words[1])
	if err != nil || !slices.ContainsFunc(networks, func(n netip.Prefix) bool { return n.Contains(host) }) {
		return ""
	}
	switch {
	case words[0] == "card" && len(words) == 2:
		return card(host).String()
	case words[0] == "wake" && len(words) == 3:
		to, err := net.ParseMAC(words[2])
		if err == nil && len(to) == 6 {
			if err = send(to, host); err == nil {
				return "ok"
			}
		}
		log.Printf("[WAKE] %s cannot be woken: %v", host, err)
	}
	return ""
}
