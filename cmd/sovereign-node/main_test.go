package main

import (
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

// TestMain lets a test run this binary as the node: main reads flags and the environment and may
// end the process, so it is started in one of its own.
func TestMain(m *testing.M) {
	if os.Getenv("NERONET_TEST_RUN_MAIN") == "1" {
		main()
		return
	}
	os.Exit(m.Run())
}

// An operator who asks for hybrid handshakes only must get that or no node. An unknown value is
// used because the node repeats it when it refuses: that proves the setting arrived.
func TestThePostQuantumSettingReachesTheNode(t *testing.T) {
	for name, c := range map[string]struct{ args, env []string }{
		"flag":        {args: []string{"-post-quantum", "requird"}},
		"environment": {env: []string{"SOVEREIGN_POST_QUANTUM=requird"}},
	} {
		t.Run(name, func(t *testing.T) {
			cmd := exec.Command(os.Args[0], c.args...)
			cmd.Dir = t.TempDir()
			cmd.Env = append(append(os.Environ(), "NERONET_TEST_RUN_MAIN=1"), c.env...)
			stop := time.AfterFunc(20*time.Second, func() { _ = cmd.Process.Kill() })
			defer stop.Stop()
			out, err := cmd.CombinedOutput()
			if err == nil || !strings.Contains(string(out), `post-quantum mode "requird"`) {
				t.Fatalf("err = %v, output:\n%s", err, out)
			}
		})
	}
}
