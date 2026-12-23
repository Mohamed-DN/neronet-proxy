//go:build rgwit

package remotegw

import (
	"encoding/pem"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/control"
)

// The package's own unit, with the sandbox it ships, tells the control plane where the node can be reached. Under a
// sandbox that hides the interfaces the node works and stays on the relay for ever, and nothing else shows it.
//
// It runs where scripts/dev/test-neronet-gateway-systemd.sh installed the package.
func TestTheInstalledUnitDeclaresItsAddresses(t *testing.T) {
	unit := os.Getenv("NODE_UNIT")
	if unit == "" {
		t.Skip("NODE_UNIT is not set: needs the installed package and systemd")
	}
	const private, stated, others = "192.0.2.10", "203.0.113.10", "100.64.0.77"
	run := func(name string, args ...string) {
		t.Helper()
		if out, err := exec.Command(name, args...).CombinedOutput(); err != nil {
			t.Fatalf("%s %v: %v\n%s", name, args, err, out)
		}
	}
	// A private address, and one of another VPN that uses the range of the mesh.
	for _, a := range []string{private, others} {
		run("ip", "addr", "add", a+"/32", "dev", "lo")
		t.Cleanup(func() { _ = exec.Command("ip", "addr", "del", a+"/32", "dev", "lo").Run() })
	}

	cp := newStubControl(t, true, nil, nil, control.NetmapPeer{})
	cp.override = &control.NetmapResponse{
		Version: 1, GeneratedAtUnix: time.Now().Unix(), MaxStalenessSeconds: 3600,
		Self: control.NetmapSelf{OverlayIPv4: "100.64.0.9", MTU: 1280, ListenPort: 51820},
	}
	const settings, ca = "/etc/neronet-gateway/node.env", "/etc/neronet-gateway/control-ca.pem"
	before, err := os.ReadFile(settings)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("systemctl", "stop", unit).Run()
		_ = os.WriteFile(settings, before, 0o600)
		_ = os.Remove(ca)
	})
	pinned := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cp.srv.Certificate().Raw})
	if err := os.WriteFile(ca, pinned, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(settings, fmt.Appendf(nil, "SOVEREIGN_CONTROL_PLANE_URL=%s\nSOVEREIGN_CONTROL_PLANE_CA=%s\nSOVEREIGN_PUBLIC_ENDPOINT=%s\n",
		cp.srv.URL, ca, stated), 0o600); err != nil {
		t.Fatal(err)
	}
	run("systemctl", "restart", unit)
	defer func() {
		if t.Failed() {
			out, _ := exec.Command("journalctl", "-u", unit, "--no-pager", "-n", "60", "-o", "cat").CombinedOutput()
			t.Logf("%s", out)
		}
	}()

	var last []string
	declared := func() bool {
		cp.mu.Lock()
		defer cp.mu.Unlock()
		last = nil
		if n := len(cp.beats); n > 0 {
			for _, e := range cp.beats[n-1].Endpoints {
				last = append(last, fmt.Sprintf("%s:%d", e.IPAddress, e.Port))
			}
		}
		return contains(last, stated+":51820") && contains(last, private+":51820")
	}
	for end := time.Now().Add(60 * time.Second); !declared(); time.Sleep(200 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("the node declares %v, want its own %s and the stated %s", last, private, stated)
		}
	}
	if last[0] != stated+":51820" {
		t.Errorf("the stated address is not first: %v", last)
	}
	if strings.Contains(strings.Join(last, " "), others) {
		t.Errorf("the address of another VPN was declared: %v", last)
	}
}
