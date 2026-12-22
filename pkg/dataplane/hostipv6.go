package dataplane

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// KernelHasIPv6 reports whether this host's kernel has IPv6 at all. Without it (built out, or booted with
// ipv6.disable=1) no IPv6 address, route or rule can be set, and no IPv6 packet can leave either. IPv6 that is
// only switched off for some interfaces counts as present: others may still carry it. What cannot be told
// apart, on another system or with no /proc, counts as present too, so that a failure is still reported.
//
// Ask again each time it matters: IPv6 can be a module that loads later. Opening a socket first makes the
// kernel load it if there is one. A refused socket is not enough on its own, a sandbox refuses it too.
func KernelHasIPv6() bool { return ipv6Available() || kernelHasIPv6("/proc") }

func kernelHasIPv6(procRoot string) bool {
	if _, err := os.Stat(filepath.Join(procRoot, "net", "dev")); err != nil {
		return true
	}
	_, err := os.Stat(filepath.Join(procRoot, "net", "if_inet6"))
	return !errors.Is(err, fs.ErrNotExist)
}

// enableInterfaceIPv6 turns IPv6 on for the node's own interface, which inherits "off" where the host's default
// is off. Without it the overlay's IPv6 range would have no route into the tunnel, and a connection to a peer's
// IPv6 address would follow the host's default route in the clear.
func enableInterfaceIPv6(procRoot, ifname string) error {
	path := filepath.Join(procRoot, "sys", "net", "ipv6", "conf", ifname, "disable_ipv6")
	v, err := os.ReadFile(path)
	if err != nil || len(v) == 0 || v[0] != '1' {
		return nil // already on, or not there: setting the address reports what is wrong
	}
	return os.WriteFile(path, []byte("0"), 0o644)
}
