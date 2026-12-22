package meshnode

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/bridge"
	"github.com/sovereign/proxy/v4/pkg/crypto"
)

func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

// A library that ends the process on a bad setting cannot be embedded. Start returns the error, after
// stopping whatever it had started, where the binary used to call log.Fatalf.
func TestStartReturnsErrorsInsteadOfEndingTheProcess(t *testing.T) {
	dir := t.TempDir()

	// An open proxy beyond loopback without credentials is refused, as the binary always did.
	_, err := Start(context.Background(), Params{
		SocksAddr:    "0.0.0.0:0",
		IdentityPath: filepath.Join(dir, "a.key"),
		ControlURL:   "http://127.0.0.1:1",
	})
	if err == nil || !strings.Contains(err.Error(), "Refusing to start") {
		t.Fatalf("got %v", err)
	}

	// A later failure stops the proxies that were already listening.
	socks := freeAddr(t)
	_, err = Start(context.Background(), Params{
		SocksAddr:    socks,
		IdentityPath: filepath.Join(dir, "b.key"),
		ControlURL:   "http://127.0.0.1:1",
		CountryCode:  "not-a-country",
	})
	if err == nil || !strings.Contains(err.Error(), "Invalid -country") {
		t.Fatalf("got %v", err)
	}
	ln, lerr := net.Listen("tcp", socks)
	if lerr != nil {
		t.Fatalf("the SOCKS5 proxy of a node that failed to start is still listening: %v", lerr)
	}
	_ = ln.Close()
}

// A node can be embedded without the proxies the binary has: empty addresses start none.
func TestEmptyProxyAddressesStartNoProxy(t *testing.T) {
	_, err := Start(context.Background(), Params{
		IdentityPath: filepath.Join(t.TempDir(), "c.key"),
		ControlURL:   "http://127.0.0.1:1",
		CountryCode:  "not-a-country",
	})
	if err == nil || !strings.Contains(err.Error(), "Invalid -country") {
		t.Fatalf("the node failed on something other than the setting under test: %v", err)
	}
}

func TestHandleStopIsIdempotent(t *testing.T) {
	calls := 0
	h := &Handle{closers: []func(){func() { calls++ }}, nodeID: &currentNodeID{}, netmaps: &netmapHolder{}}
	h.Stop()
	h.Stop()
	if calls != 1 {
		t.Errorf("closers ran %d times", calls)
	}
	if h.NodeID() != "" || h.NetmapVersion() != 0 {
		t.Error("a handle with nothing registered reports a node")
	}
}

// After a key change a failed start is tried again in the same process, so it may leave no port behind.
func TestADataPlaneThatFailedToStartCanStartAgain(t *testing.T) {
	dir := t.TempDir()
	kp, err := crypto.GenerateKeypair()
	if err != nil {
		t.Fatal(err)
	}
	socks := freeAddr(t)
	// Read without complaint, and refused only by the device: the same key twice.
	peer := `{"public_key":"` + strings.Repeat("ab", 32) + `","allowed_ips":["100.64.0.10/32"]}`
	bad := filepath.Join(dir, "bad.json")
	good := filepath.Join(dir, "good.json")
	_ = os.WriteFile(bad, []byte(`{"addresses":["100.64.0.9/32"],"peers":[`+peer+`,`+peer+`]}`), 0o600)
	_ = os.WriteFile(good, []byte(`{"addresses":["100.64.0.9/32"]}`), 0o600)
	start := func(spike string) (func(), error) {
		return startDataplane(context.Background(), dataplaneOptions{
			Mode: "netstack", SpikeConfig: spike, Keypair: kp, IdentityPath: filepath.Join(dir, "id.key"),
			Netfilter:        acl.NewNetstackFilter(),
			Bridge:           bridge.NewNetstackBridge(bridge.NewSandboxPolicyEngine(bridge.SandboxPolicyConfig{}), nil, nil),
			VLESSSocksListen: socks, VLESSSocksAddr: socks, XrayConfig: filepath.Join(dir, "xray.json"),
		})
	}
	if _, err := start(bad); err == nil {
		t.Fatal("the first start was meant to fail")
	}
	stop, err := start(good)
	if err != nil {
		t.Fatalf("the second start: %v", err)
	}
	stop()
}
