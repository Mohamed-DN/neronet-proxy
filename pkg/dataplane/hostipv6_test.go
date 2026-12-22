package dataplane

import (
	"os"
	"path/filepath"
	"testing"
)

func procTree(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, body := range files {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestKernelHasIPv6(t *testing.T) {
	for _, c := range []struct {
		name  string
		files map[string]string
		want  bool
	}{
		{"no /proc: cannot tell", nil, true},
		{"kernel without IPv6", map[string]string{"net/dev": ""}, false},
		{"kernel with IPv6", map[string]string{"net/dev": "", "net/if_inet6": ""}, true},
	} {
		if got := kernelHasIPv6(procTree(t, c.files)); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

func TestIPv6IsTurnedOnForTheNodesOwnInterfaceOnly(t *testing.T) {
	root := procTree(t, map[string]string{
		"sys/net/ipv6/conf/nero0/disable_ipv6": "1\n",
		"sys/net/ipv6/conf/eth0/disable_ipv6":  "1\n",
	})
	if err := enableInterfaceIPv6(root, "nero0"); err != nil {
		t.Fatal(err)
	}
	for ifname, want := range map[string]string{"nero0": "0", "eth0": "1\n"} {
		got, err := os.ReadFile(filepath.Join(root, "sys", "net", "ipv6", "conf", ifname, "disable_ipv6"))
		if err != nil || string(got) != want {
			t.Errorf("%s: %q, %v; want %q", ifname, got, err, want)
		}
	}
	if err := enableInterfaceIPv6(root, "absent0"); err != nil {
		t.Errorf("an interface with no setting: %v", err)
	}
}
