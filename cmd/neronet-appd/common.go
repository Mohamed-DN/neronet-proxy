package main

import (
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/config"
	"github.com/sovereign/proxy/v4/pkg/control"
	"github.com/sovereign/proxy/v4/pkg/keystore"
)

func platform() string {
	switch runtime.GOOS {
	case "darwin":
		return "macos"
	default:
		return runtime.GOOS
	}
}

// common is what every platform's service is configured with.
type common struct {
	controlURL, controlCA, stateDir, deviceName, dataplane, socks *string
	udpWait, retryInitial, retryMax                               *time.Duration
	noEndpoints, portMapping, useTPM                              *bool

	// Linux: where the programs of the app's owner ask who is calling, and that owner.
	whoisSocket string
	whoisUID    int
}

// bindCommon registers the flags every platform has. The defaults that differ (the state directory, the
// data plane, the SOCKS listener) are the caller's.
func bindCommon(fs *flag.FlagSet, stateDir, dataplane, socks string) *common {
	return &common{
		controlURL:   config.BindStringFlag(fs, "control-url", "NERONET_APP_CONTROL_URL", "", "Address of the console, e.g. https://console.example.com"),
		controlCA:    config.BindStringFlag(fs, "control-ca", "NERONET_APP_CONTROL_CA", "", "PEM file of the only CA trusted for the console; empty uses the system roots"),
		stateDir:     config.BindStringFlag(fs, "state-dir", "NERONET_APP_STATE_DIR", stateDir, "Where the app keeps its keys and its stored netmap"),
		deviceName:   config.BindStringFlag(fs, "name", "NERONET_APP_DEVICE_NAME", "", "Device name shown to the person who approves the sign-in (stated by the app, not checked)"),
		useTPM:       config.BindBoolFlag(fs, "tpm", "NERONET_APP_TPM", false, "Linux: seal the app's keys to this machine's TPM 2.0, so that a copy of its files does not open elsewhere. Clearing the TPM then signs the device out for good"),
		dataplane:    config.BindStringFlag(fs, "dataplane", "NERONET_APP_DATAPLANE", dataplane, "netstack (userspace, no privilege) or tun"),
		socks:        config.BindStringFlag(fs, "socks", "NERONET_APP_SOCKS", socks, "Loopback SOCKS5 that carries a program's traffic into the mesh (netstack); empty starts none"),
		udpWait:      config.BindDurationFlag(fs, "udp-wait", "NERONET_APP_UDP_WAIT", 8*time.Second, "How long UDP may go without a handshake before it counts as blocked and the relay (WebSocket on 443) is tried"),
		retryInitial: config.BindDurationFlag(fs, "udp-retry-initial", "NERONET_APP_UDP_RETRY_INITIAL", 15*time.Second, "On the relay: first try of UDP again after this long; the tries double up to -udp-retry-max"),
		retryMax:     config.BindDurationFlag(fs, "udp-retry-max", "NERONET_APP_UDP_RETRY_MAX", 5*time.Minute, "On the relay: the longest wait between two tries of UDP"),
		noEndpoints:  config.BindBoolFlag(fs, "no-endpoints", "NERONET_APP_NO_ENDPOINTS", false, "Tell the console no UDP address for this device (peers reach it through a relay, or by a path learned from its own packets), as on a phone that cannot list its interfaces"),
		// Not on Windows: its firewall lets nobody in who was not called first, so the open port would lead nowhere.
		portMapping: config.BindBoolFlag(fs, "port-mapping", "NERONET_APP_PORT_MAPPING", runtime.GOOS != "windows", "Let an administrator switch on in the console that this device asks its home router (NAT-PMP or UPnP) to let packets for the WireGuard port in; false: it never asks"),
	}
}

// build makes the core and its tunnel from the configuration. The tunnel's leftovers from a killed run are
// cleared before the core exists.
func (c *common) build() (*clientcore.Core, *clientcore.MeshTunnel, error) {
	if *c.controlURL == "" {
		return nil, nil, errors.New("-control-url is required")
	}
	name := *c.deviceName
	if name == "" {
		name, _ = os.Hostname()
	}
	var caPEM []byte
	if *c.controlCA != "" {
		var err error
		if caPEM, err = os.ReadFile(*c.controlCA); err != nil {
			return nil, nil, fmt.Errorf("cannot read the console CA: %w", err)
		}
	}
	console, err := clientcore.NewHTTPConsole(*c.controlURL, caPEM)
	if err != nil {
		return nil, nil, err
	}
	var ctl *control.Client
	if len(caPEM) > 0 {
		ctl, err = control.NewClientWithCA(*c.controlURL, caPEM)
		if err != nil {
			return nil, nil, err
		}
	} else {
		ctl = control.NewClient(*c.controlURL)
	}
	if err := os.MkdirAll(*c.stateDir, 0o700); err != nil {
		return nil, nil, err
	}
	store, err := openKeyStore(filepath.Join(*c.stateDir, "keys"), *c.useTPM)
	if err != nil {
		return nil, nil, fmt.Errorf("key store: %w", err)
	}
	tunnel, err := clientcore.NewMeshTunnel(clientcore.MeshConfig{
		ControlURL: *c.controlURL, ControlCAPath: *c.controlCA, StateDir: *c.stateDir, DataplaneMode: *c.dataplane, SocksAddr: *c.socks,
		UDPWait: *c.udpWait, RetryInitial: *c.retryInitial, RetryMax: *c.retryMax, NoEndpoints: *c.noEndpoints, PortMapping: *c.portMapping,
		WhoisSocket: c.whoisSocket, WhoisUID: c.whoisUID,
	})
	if err != nil {
		return nil, nil, err
	}
	tunnel.ClearStale()
	core, err := clientcore.New(clientcore.Config{
		Platform: platform(), DeviceName: name, Console: console, Enroller: clientcore.ControlEnroller{Client: ctl},
		Tunnel: tunnel, Store: store,
	})
	if err != nil {
		return nil, nil, err
	}
	return core, tunnel, nil
}

// openKeyStore opens the app's key store. Asking for the TPM where there is none is an
// error: the person would otherwise believe in a protection the device does not have.
func openKeyStore(dir string, useTPM bool) (keystore.KeyStore, error) {
	if useTPM {
		return keystore.NewKeyStoreByBackend("linux_tpm2", dir)
	}
	return keystore.NewDefaultKeyStore(dir)
}
