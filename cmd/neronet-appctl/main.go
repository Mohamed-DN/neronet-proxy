// neronet-appctl drives neronet-appd over its local socket: the headless stand-in for the app's interface,
// and the tool the end-to-end scenario uses. It checks who is listening before it says anything.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"strconv"
	"time"

	"golang.org/x/net/proxy"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/release"
)

func usage() {
	fmt.Fprintln(os.Stderr, "usage: neronet-appctl [-socket PATH] [-service-uid N] state|status|signin|connect|disconnect|signout [force]|exit NAME|exits|lan allow|deny|killswitch auto|on|lockdown|off|order forced METHOD...|echo SOCKS HOST:PORT [TEXT]|verify [-installed vX.Y.Z] MANIFEST FILE...|update -installed vX.Y.Z [-file NAME -dir DIR]")
	os.Exit(2)
}

func fail(format string, a ...any) {
	fmt.Fprintf(os.Stderr, format+"\n", a...)
	os.Exit(1)
}

func main() {
	socket := flag.String("socket", "", "path of the service socket (Linux), or the named pipe (Windows; default the app's pipe)")
	serviceUID := flag.Int("service-uid", os.Geteuid(), "the user the service runs as (Linux)")
	serviceSID := flag.String("service-sid", "", "the account the service runs as (Windows); default SYSTEM")
	flag.Parse()
	args := flag.Args()
	if len(args) == 0 {
		usage()
	}
	switch args[0] {
	case "echo":
		echo(args[1:])
		return
	case "verify":
		trusted, err := release.TrustedSigners()
		if err != nil {
			fail("verify: %v", err)
		}
		said, err := verifyDownload(args[1:], trusted)
		if err != nil {
			fail("verify: %v. Do not install it.", err)
		}
		fmt.Println(said)
		return
	case "update":
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
		said, err := update(ctx, release.Source{}, args[1:])
		stop()
		if err != nil {
			fail("update: %v", err)
		}
		fmt.Println(said)
		return
	}
	conn, err := dialService(*socket, *serviceUID, *serviceSID)
	if err != nil {
		fail("neronet-appctl: cannot reach the service: %v", err)
	}
	cl := clientcore.NewClient(conn)
	defer cl.Close()

	var cmd string
	var a any
	human := false
	switch args[0] {
	case "state":
		cmd = "state.get"
	case "status":
		cmd = "state.get"
		human = true
	case "signin":
		cmd = "signin.start"
	case "connect":
		cmd = "connect"
	case "disconnect":
		cmd = "disconnect"
	case "signout":
		cmd = "signout"
		a = map[string]bool{"force": len(args) > 1 && args[1] == "force"}
	case "exit":
		if len(args) != 2 {
			usage()
		}
		cmd, a = "exit.set", map[string]string{"name": args[1]}
	case "exits":
		cmd = "exit.list"
	case "lan":
		if len(args) != 2 || (args[1] != "allow" && args[1] != "deny") {
			usage()
		}
		cmd, a = "lan.set", map[string]bool{"allow": args[1] == "allow"}
	case "killswitch":
		if len(args) != 2 {
			usage()
		}
		cmd, a = "killswitch.set", map[string]string{"mode": args[1]}
	case "order":
		if len(args) < 3 {
			usage()
		}
		forced, _ := strconv.ParseBool(args[1])
		cmd, a = "order.set", map[string]any{"methods": args[2:], "forced": forced}
	default:
		usage()
	}
	resp, err := cl.Do(cmd, a)
	if err != nil {
		fail("neronet-appctl: %v", err)
	}
	if human && resp.OK && resp.State != nil {
		fmt.Print(statusText(resp.State))
		return
	}
	out, _ := json.Marshal(resp)
	fmt.Println(string(out))
	if !resp.OK {
		os.Exit(1)
	}
}

// echo dials host:port and speaks the overlay echo protocol: a mode byte 'E', then whatever is sent comes
// back. The first argument is a SOCKS5 proxy, or "direct" for the machine's own network (a tunnel that
// carries the whole computer, no proxy).
func echo(args []string) {
	if len(args) < 2 {
		usage()
	}
	text := "neronet"
	if len(args) > 2 {
		text = args[2]
	}
	got, err := echoOnce(args[0], args[1], text)
	if err != nil {
		fail("echo: %v", err)
	}
	fmt.Println(got)
}

func echoOnce(socks, target, text string) (string, error) {
	var cd proxy.ContextDialer = &net.Dialer{Timeout: 5 * time.Second}
	if socks != "direct" {
		d, err := proxy.SOCKS5("tcp", socks, nil, &net.Dialer{Timeout: 5 * time.Second})
		if err != nil {
			return "", err
		}
		var ok bool
		if cd, ok = d.(proxy.ContextDialer); !ok {
			return "", errors.New("the proxy dialer cannot take a deadline")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	conn, err := cd.DialContext(ctx, "tcp", target)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(8 * time.Second))
	if _, err := conn.Write(append([]byte{'E'}, text...)); err != nil {
		return "", err
	}
	buf := make([]byte, len(text))
	n := 0
	for n < len(buf) {
		m, err := conn.Read(buf[n:])
		n += m
		if err != nil {
			break
		}
	}
	if string(buf[:n]) != text {
		return "", fmt.Errorf("got %q, want %q", buf[:n], text)
	}
	return string(buf[:n]), nil
}
