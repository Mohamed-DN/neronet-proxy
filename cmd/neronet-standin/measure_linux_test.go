package main

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sovereign/proxy/v4/pkg/standin"
)

// TestMemory measures the real program: NERONET_STANDIN_BINARY=<built program> go test -run TestMemory -v. It takes three
// minutes, because the program asks the judge once a minute.
func TestMemory(t *testing.T) {
	program := os.Getenv("NERONET_STANDIN_BINARY")
	if program == "" {
		t.Skip("a measurement, needs NERONET_STANDIN_BINARY")
	}
	b := newBench(t)
	b.nodes, b.rules = 200, true
	if n, err := strconv.Atoi(os.Getenv("NERONET_STANDIN_DEVICES")); err == nil {
		b.nodes = n
	}
	cfg, j, cert := goodSettings(t, t.TempDir())
	cmd := exec.Command(program, "-listen-addr", "127.0.0.1:18449", "-relay-listen-addr", "127.0.0.1:18450", "-tls-cert", cfg.CertFile, "-tls-key", cfg.KeyFile,
		"-state-dir", cfg.StateDir, "-judge-url", cfg.JudgeURL, "-judge-key", judge, "-home-key", home, "-ca-file", cfg.CAFile)
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	memory := func(when string) {
		t.Helper()
		raw := must(os.ReadFile(fmt.Sprintf("/proc/%d/status", cmd.Process.Pid)))
		t.Logf("%-32s %s", when, strings.Join(regexp.MustCompile(`(VmHWM|VmRSS|RssAnon):\s+\d+ kB`).FindAllString(string(raw), -1), "  "))
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert)
	client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots}, MaxConnsPerHost: 20}, Timeout: time.Minute}
	send := func(method, path string, body []byte, credential string) int {
		r := must(http.NewRequest(method, "https://127.0.0.1:18449"+path, bytes.NewReader(body)))
		r.Header.Set("Authorization", "Bearer "+credential)
		resp, err := client.Do(r)
		if err != nil {
			return 0
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, resp.Body)
		return resp.StatusCode
	}
	eventually(t, "the start", func() bool { return send("GET", "/", nil, "") == 404 })
	time.Sleep(3 * time.Second)
	memory("asleep, no box")
	box := b.boxBody(1, nil)
	t.Logf("the box has %d KiB, a state %d", len(box)>>10, len(b.state(0).Payload)>>10)
	if status := send("PUT", "/v1/box", box, ""); status != 200 {
		t.Fatalf("box: %d", status)
	}
	time.Sleep(time.Second)
	memory("after the box")
	w := b.word(b.grant(5, standin.KindPeople, 60))
	j.say(200, w)
	time.Sleep(61 * time.Second)
	memory("standing in, nobody asked yet")
	took := time.Now()
	for range 3 {
		var wg sync.WaitGroup
		for i := range b.nodes {
			wg.Go(func() {
				body := must(json.Marshal(standin.BeatRequest{NodeID: nodeID(i), Nonce: strings.Repeat("0f", 16), Endpoints: []string{"192.0.2.1:51820", "[2001:db8::1]:51820"}, RelayHomes: []string{"relay-1"}}))
				if status := send("POST", "/v1/beat", body, nodeCred(i)); i != 3 && status != 200 {
					t.Errorf("device %d gets %d", i, status)
				}
			})
		}
		wg.Wait()
	}
	t.Logf("%d answers in %s", 3*b.nodes, time.Since(took).Round(time.Millisecond))
	memory(fmt.Sprintf("standing in, %d devices", b.nodes))
	j.say(200, word{Phase: "closing", Number: 5, Stop: true})
	time.Sleep(63 * time.Second)
	memory("asleep again")
}
