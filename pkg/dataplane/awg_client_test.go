//go:build awg && awgclient && linux

package dataplane

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/crypto"
)

// The official AmneziaWG client programs (amneziawg-go and awg-quick, built from their
// release tags) against the gateway, with a profile in the exact form the console writes
// (console/frontend/src/devices/golden/amneziawg.conf). Unlike awg_interop_test.go, nothing on the client
// side is ours: awg-quick reads the file, creates the interface and the kernel sends the traffic.
//
// Needs root, /dev/net/tun and iproute2. Run with scripts/dev/test-amneziawg.sh, which sets
//
//	AWG_TOOLS    directory with awg and awg-quick
//	AWG_CURRENT  amneziawg-go of the generation the vendored engine follows
//	AWG_OLD      amneziawg-go of generation 2, what an app that was never updated runs

func requiredEnv(t *testing.T, name string) string {
	t.Helper()
	v := os.Getenv(name)
	if v == "" {
		t.Fatalf("%s is not set: run scripts/dev/test-amneziawg.sh", name)
	}
	return v
}

// consoleProfile writes the profile as wgConfig.ts does. DNS is left out: awg-quick would
// need resolvconf for it, and mesh names have their own test.
func consoleProfile(p AWGParams, private, gateway [32]byte, port uint16) string {
	pskBytes, _ := hex.DecodeString(testPSK)
	b64 := base64.StdEncoding.EncodeToString
	var b strings.Builder
	fmt.Fprintf(&b, "# NeroNet-Profile: 1\n[Interface]\nPrivateKey = %s\nAddress = %s/32\nMTU = %d\n", b64(private[:]), awgClientAddr, 1420-p.S4)
	fmt.Fprintf(&b, "Jc = %d\nJmin = %d\nJmax = %d\nS1 = %d\nS2 = %d\nS3 = %d\nS4 = %d\nH1 = %s\nH2 = %s\nH3 = %s\nH4 = %s\n",
		p.Jc, p.Jmin, p.Jmax, p.S1, p.S2, p.S3, p.S4, p.H1, p.H2, p.H3, p.H4)
	if p.HeaderProtectionKey != "" {
		fmt.Fprintf(&b, "HeaderProtectionKey = %s\nContentPaddingAddition = %s\n", p.HeaderProtectionKey, p.ContentPadding)
	}
	fmt.Fprintf(&b, "\n[Peer]\nPublicKey = %s\nPresharedKey = %s\nEndpoint = 127.0.0.1:%d\nAllowedIPs = 100.64.0.0/10\nPersistentKeepalive = 25\n",
		b64(gateway[:]), b64(pskBytes), port)
	return b.String()
}

type clientGateway struct {
	g, n   *testNode
	port   uint16
	keys   *crypto.Keypair
	filter *acl.NetstackFilter
}

func newClientGateway(t *testing.T, params AWGParams) *clientGateway {
	t.Helper()
	g := newTestNode(t, gwAddr+"/10", nil)
	n := newTestNode(t, meshAddr+"/10", nil)
	if err := g.dev.StartAWG(AWGConfig{Params: params}); err != nil {
		t.Fatal(err)
	}
	port, err := g.dev.AWGPort()
	if err != nil {
		t.Fatal(err)
	}
	keys, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	device := Peer{
		PublicKey:    hex.EncodeToString(keys.PublicKey[:]),
		AllowedIPs:   []netip.Prefix{prefix32(awgClientAddr)},
		PresharedKey: testPSK,
		Profile:      true,
		AWG:          true,
	}
	if err := g.dev.SetPeers([]Peer{n.peerEntry(), device}); err != nil {
		t.Fatal(err)
	}
	gw := g.peerEntry()
	gw.AllowedIPs = []netip.Prefix{prefix32(gwAddr), prefix32(awgClientAddr)}
	if err := n.dev.SetPeers([]Peer{gw}); err != nil {
		t.Fatal(err)
	}
	fx := &clientGateway{g: g, n: n, port: port, keys: keys, filter: acl.NewNetstackFilter()}
	fx.filter.UpdatePolicy(allowAllPolicy())
	table := NewForwardTable()
	table.AddDevice(netip.MustParseAddr(awgClientAddr), fx.filter)
	g.dev.SetForwarding(table)
	return fx
}

// connect runs `awg-quick up` with the given engine and takes the interface down at the end.
func (fx *clientGateway) connect(t *testing.T, engine string, p AWGParams) error {
	t.Helper()
	tools := requiredEnv(t, "AWG_TOOLS")
	conf := filepath.Join(t.TempDir(), "nnawg0.conf")
	if err := os.WriteFile(conf, []byte(consoleProfile(p, fx.keys.PrivateKey, fx.g.keys.PublicKey, fx.port)), 0o600); err != nil {
		t.Fatal(err)
	}
	run := func(action string) ([]byte, error) {
		cmd := exec.Command(filepath.Join(tools, "awg-quick"), action, conf)
		cmd.Env = append(os.Environ(), "PATH="+tools+":"+os.Getenv("PATH"), "WG_QUICK_USERSPACE_IMPLEMENTATION="+engine)
		return cmd.CombinedOutput()
	}
	out, err := run("up")
	if err != nil {
		return fmt.Errorf("awg-quick up: %w\n%s", err, out)
	}
	t.Cleanup(func() {
		if out, err := run("down"); err != nil {
			t.Errorf("awg-quick down: %v\n%s", err, out)
		}
	})
	return nil
}

// exchange sends size bytes to the mesh node through the kernel and the official client,
// and expects them back unchanged.
func exchange(port uint16, size int, total time.Duration) error {
	c, err := net.DialTimeout("tcp", netip.AddrPortFrom(netip.MustParseAddr(meshAddr), port).String(), total)
	if err != nil {
		return err
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(total))
	want := bytes.Repeat([]byte("neronet-"), size/8)
	go func() { _, _ = c.Write(want) }()
	got := make([]byte, len(want))
	if _, err := io.ReadFull(c, got); err != nil {
		return err
	}
	if !bytes.Equal(got, want) {
		return fmt.Errorf("%d bytes came back changed", len(want))
	}
	return nil
}

func TestAmneziaClientProgram(t *testing.T) {
	current, old := requiredEnv(t, "AWG_CURRENT"), requiredEnv(t, "AWG_OLD")
	const megabytes = 8 << 20

	for _, c := range []struct {
		name, engine string
		params       AWGParams
	}{
		{"generation 3 profile, current client", current, testAWG3Params()},
		{"generation 2 profile, current client", current, testAWGParams()},
		{"generation 2 profile, client never updated", old, testAWGParams()},
	} {
		t.Run(c.name, func(t *testing.T) {
			fx := newClientGateway(t, c.params)
			seen := sourceRecorder(t, fx.n.dev, 7000)
			if err := fx.connect(t, c.engine, c.params); err != nil {
				t.Fatal(err)
			}
			if err := exchange(7000, megabytes, 40*time.Second); err != nil {
				t.Fatal(err)
			}
			if from, _, _ := net.SplitHostPort(<-seen); from != awgClientAddr {
				t.Fatalf("the mesh node saw %s, not the device's own address", from)
			}
			fx.filter.UpdatePolicy(devicePolicy(awgClientAddr,
				[]acl.CompiledFilterRule{rule(meshAddr, acl.ProtocolALL, 0, acl.ActionDrop)}, nil))
			if err := exchange(7000, 8, 4*time.Second); err == nil {
				t.Fatal("the device still reached the mesh node after a rule dropped it")
			}
		})
	}

	t.Run("another header key gets no answer", func(t *testing.T) {
		fx := newClientGateway(t, testAWG3Params())
		sourceRecorder(t, fx.n.dev, 7000)
		wrong := testAWG3Params()
		wrong.HeaderProtectionKey = testHeaderKey(2)
		if err := fx.connect(t, current, wrong); err != nil {
			t.Fatal(err)
		}
		if err := exchange(7000, 8, 6*time.Second); err == nil {
			t.Fatal("a client with another header protection key got through")
		}
	})

	t.Run("a client never updated refuses a generation 3 profile", func(t *testing.T) {
		fx := newClientGateway(t, testAWG3Params())
		err := fx.connect(t, old, testAWG3Params())
		if err == nil || !strings.Contains(err.Error(), "Invalid argument") {
			t.Fatalf("expected the client to refuse the profile, so that the person learns the app is too old; got %v", err)
		}
	})
}
