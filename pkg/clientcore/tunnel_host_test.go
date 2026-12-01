package clientcore

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/tun"

	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/meshnode"
)

// hostDevice is an interface somebody else made (the Android VpnService's).
type hostDevice struct {
	tun.Device
	closed atomic.Int32
}

func (d *hostDevice) Close() error { d.closed.Add(1); return nil }
func (d *hostDevice) File() *os.File {
	return nil
}

func hostTunnel(t *testing.T, dev *hostDevice, start func(context.Context, meshnode.Options) (nodeHandle, error)) *MeshTunnel {
	t.Helper()
	var gotNames atomic.Int32
	tn, err := NewMeshTunnel(MeshConfig{
		ControlURL: "https://console.example.com", StateDir: t.TempDir(), DataplaneMode: "tun",
		TUN:     func() (tun.Device, error) { return dev, nil },
		OnNames: func(*control.NetmapResponse, []control.NetmapPeer) { gotNames.Add(1) },
	})
	if err != nil {
		t.Fatal(err)
	}
	tn.start = start
	tn.poll = 5 * time.Millisecond
	return tn
}

func TestAHostThatMadeTheInterfaceGivesItToTheNodeAndGetsNoHostSetup(t *testing.T) {
	dev := &hostDevice{}
	var got meshnode.Options
	node := &fakeNode{}
	node.ready.Store(true)
	tn := hostTunnel(t, dev, func(_ context.Context, o meshnode.Options) (nodeHandle, error) { got = o; return node, nil })
	if tn.names != nil || tn.ks != nil || tn.routes != nil {
		t.Fatal("a host-owned interface got a resolver, a kill switch or routes of its own")
	}
	if err := tn.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey(), ExitNodeID: "pk_0123456789abcdef"}); err != nil {
		t.Fatalf("an exit on a host-owned interface: %v", err)
	}
	if got.DataplaneMode != "tun" || got.ExternalTUN != dev {
		t.Errorf("the node was not given the host's interface: mode %q, device %v", got.DataplaneMode, got.ExternalTUN)
	}
	if got.OnNames == nil {
		t.Error("the host is not told the mesh names")
	}
}

func TestADeviceTheNodeNeverTookIsClosedWhenTheStartFails(t *testing.T) {
	dev := &hostDevice{}
	tn := hostTunnel(t, dev, func(context.Context, meshnode.Options) (nodeHandle, error) {
		return nil, errors.New("no route to the console")
	})
	if err := tn.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()}); err == nil {
		t.Fatal("up succeeded")
	}
	if dev.closed.Load() != 1 {
		t.Errorf("the device was closed %d times", dev.closed.Load())
	}
}

func TestAHostOwnedInterfaceMustBeSetUpAgainWhenTheExitStartsOrEnds(t *testing.T) {
	node := &fakeNode{}
	node.ready.Store(true)
	tn := hostTunnel(t, &hostDevice{}, func(context.Context, meshnode.Options) (nodeHandle, error) { return node, nil })
	if err := tn.Up(context.Background(), UpRequest{Method: MethodWireGuard, Key: testKey()}); err != nil {
		t.Fatal(err)
	}
	if err := tn.SetExit(context.Background(), "pk_0123456789abcdef", false); !errors.Is(err, ErrHostMustReconfigure) {
		t.Errorf("starting an exit: %v", err)
	}
	if tn.ExitStatus() != "" {
		t.Errorf("the exit status says %q although nothing routes to it", tn.ExitStatus())
	}
}
