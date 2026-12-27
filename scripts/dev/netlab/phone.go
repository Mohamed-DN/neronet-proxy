package main

import (
	"bufio"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"
)

// phone is a phone with the plain WireGuard app: an unmodified wireguard-go on the interface phone0. It prints its
// public key and reads commands, one JSON object on a line: {"gateway": key, "psk": key, "endpoint": "host:port"} brings
// the tunnel up, and {"moved": true} is what the app does when the network changes: a new socket and one keepalive.
func phone([]string) error {
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	nic, err := tun.CreateTUN("phone0", 1280)
	if err != nil {
		return err
	}
	dev := device.NewDevice(nic, conn.NewDefaultBind(), &device.Logger{Verbosef: log.Printf, Errorf: log.Printf})
	defer dev.Close()
	answer := json.NewEncoder(os.Stdout)
	if err := answer.Encode(map[string]string{"public_key": base64.StdEncoding.EncodeToString(key.PublicKey().Bytes())}); err != nil {
		return err
	}
	asHex := func(s string) string {
		b, _ := base64.StdEncoding.DecodeString(s)
		return hex.EncodeToString(b)
	}
	in := bufio.NewScanner(os.Stdin)
	for in.Scan() {
		var c struct {
			Gateway, PSK, Endpoint string
			Moved                  bool
		}
		if err := json.Unmarshal(in.Bytes(), &c); err != nil {
			return err
		}
		switch {
		case c.Moved:
			if err := dev.BindUpdate(); err != nil {
				return err
			}
			dev.SendKeepalivesToPeersWithCurrentKeypair()
		default:
			err := dev.IpcSet(fmt.Sprintf("private_key=%x\npublic_key=%s\npreshared_key=%s\nendpoint=%s\npersistent_keepalive_interval=25\nallowed_ip=100.64.0.0/10\n",
				key.Bytes(), asHex(c.Gateway), asHex(c.PSK), c.Endpoint))
			if err != nil {
				return err
			}
			if err := dev.Up(); err != nil {
				return err
			}
		}
		if err := answer.Encode(map[string]bool{"done": true}); err != nil {
			return err
		}
	}
	return in.Err()
}
