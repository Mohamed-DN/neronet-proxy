package mobile

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	netstack "github.com/sovereign/proxy/v4/third_party/wireguard-netstack"
	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"

	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// peekedBind is the UDP bind as Android has it: it can show its sockets.
type peekedBind struct{ conn.Bind }

func (peekedBind) PeekLookAtSocketFd4() (int, error) { return 41, nil }
func (peekedBind) PeekLookAtSocketFd6() (int, error) { return -1, fmt.Errorf("no IPv6") }

func profileKeys(t *testing.T) *crypto.Keypair {
	t.Helper()
	k, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func TestAProfileCarriesTrafficAndCountsIt(t *testing.T) {
	phone, gateway := profileKeys(t), profileKeys(t)
	gwTUN, gwNet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.9.0.1")}, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	gw := device.NewDevice(gwTUN, conn.NewDefaultBind(), device.NewLogger(device.LogLevelSilent, ""))
	defer gw.Close()
	if err := gw.IpcSet(fmt.Sprintf("private_key=%x\npublic_key=%x\nallowed_ip=10.9.0.2/32\n", gateway.PrivateKey[:], phone.PublicKey[:])); err != nil {
		t.Fatal(err)
	}
	if err := gw.Up(); err != nil {
		t.Fatal(err)
	}
	port := listenOnFreePort(t, gw)

	ln, err := gwNet.ListenTCP(&net.TCPAddr{Port: 7})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); _, _ = io.Copy(c, c) }()
		}
	}()

	phoneTUN, phoneNet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.9.0.2")}, nil, 1280)
	if err != nil {
		t.Fatal(err)
	}
	var protected []int
	p, err := startProfile(phoneTUN, peekedBind{conn.NewDefaultBind()},
		fmt.Sprintf("private_key=%x\npublic_key=%x\nendpoint=127.0.0.1:%d\nallowed_ip=10.9.0.1/32\n", phone.PrivateKey[:], gateway.PublicKey[:], port),
		func(fd int) bool { protected = append(protected, fd); return true })
	if err != nil {
		t.Fatal(err)
	}
	defer p.Stop()
	if len(protected) != 1 || protected[0] != 41 {
		t.Fatalf("sockets protected when the profile is up: %v, want the one that is open", protected)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := phoneNet.DialContext(ctx, "tcp", "10.9.0.1:7")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	buf := make([]byte, 5)
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "hello" {
		t.Fatalf("echo %q, %v", buf, err)
	}

	stats, err := p.Stats()
	if err != nil {
		t.Fatal(err)
	}
	if stats.Size() != 1 || stats.At(1) != nil {
		t.Fatalf("%d peers, want 1", stats.Size())
	}
	s := stats.At(0)
	if s.PublicKey != base64.StdEncoding.EncodeToString(gateway.PublicKey[:]) || s.RxBytes == 0 || s.TxBytes == 0 {
		t.Fatalf("stats: %+v", s)
	}
	if age := time.Since(time.UnixMilli(s.LastHandshakeMs)); age < -time.Second || age > time.Minute {
		t.Fatalf("the handshake is %v old", age)
	}
	p.Stop()
	p.Stop()
}

func TestAProfileThatCannotStartSaysNoSecretAndLeavesNothing(t *testing.T) {
	keys := profileKeys(t)
	secret := hex.EncodeToString(keys.PrivateKey[:])
	for name, c := range map[string]struct {
		settings string
		protect  bool
	}{
		"a key where no key belongs":  {secret + "\n", true},
		"settings that are refused":   {"private_key=" + secret + "zz\n", true},
		"a socket left in the tunnel": {"private_key=" + secret + "\n", false},
	} {
		t.Run(name, func(t *testing.T) {
			dev, _, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr("10.9.0.2")}, nil, 1280)
			if err != nil {
				t.Fatal(err)
			}
			// The engine writes its log to the standard output it finds.
			out, err := os.Create(filepath.Join(t.TempDir(), "out"))
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			stdout := os.Stdout
			os.Stdout = out
			p, err := startProfile(dev, peekedBind{conn.NewDefaultBind()}, c.settings, func(int) bool { return c.protect })
			os.Stdout = stdout
			if logged, _ := os.ReadFile(out.Name()); strings.Contains(string(logged), secret) {
				t.Error("the log holds the private key")
			}
			if err == nil {
				p.Stop()
				t.Fatal("the profile came up")
			}
			if strings.Contains(err.Error(), secret) {
				t.Fatalf("the error holds the private key: %v", err)
			}
		})
	}
}

// listenOnFreePort gives dev a port that was free a moment ago, and another one when somebody took it in between. The
// engine cannot be asked for the port it picks itself: without IPv6 on the machine it does not know.
func listenOnFreePort(t *testing.T, dev *device.Device) int {
	t.Helper()
	var err error
	for range 10 {
		free, listenErr := net.ListenPacket("udp4", "127.0.0.1:0")
		if listenErr != nil {
			t.Fatal(listenErr)
		}
		port := free.LocalAddr().(*net.UDPAddr).Port
		_ = free.Close()
		if err = dev.IpcSet(fmt.Sprintf("listen_port=%d\n", port)); err == nil {
			return port
		}
	}
	t.Fatal(err)
	return 0
}
