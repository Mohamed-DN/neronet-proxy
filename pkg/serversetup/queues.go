package serversetup

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// queues is the room this machine gives the UDP sockets that carry the tunnels: at most (max) and to a program that asks
// for nothing (default). Rootless Podman passes a published port on with such a program. scripts/ops/udp-queues.sh does
// the same for a server from the repository and gives the reasons for the sizes.
type queues struct{ dir, conf string }

var hostQueues = queues{"/proc/sys/net/core", "/etc/sysctl.d/60-neronet.conf"}

var wantedQueues = []struct {
	name string
	size int
}{{"rmem_max", 7 << 20}, {"wmem_max", 7 << 20}, {"rmem_default", 1 << 20}, {"wmem_default", 1 << 20}}

// settings are the lines that give every queue the size it needs, or none if all have it. A larger one is kept. Only
// Linux has these files.
func (q queues) settings() []string {
	var lines []string
	small := false
	for _, w := range wantedQueues {
		raw, err := os.ReadFile(filepath.Join(q.dir, w.name))
		has, bad := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || bad != nil {
			return nil
		}
		small = small || has < w.size
		lines = append(lines, fmt.Sprintf("net.core.%s=%d", w.name, max(has, w.size)))
	}
	if !small {
		return nil
	}
	return lines
}

// raise gives the queues their size, now and after a restart. It needs the administrator's rights.
func (q queues) raise() error {
	lines := q.settings()
	if lines == nil {
		return nil
	}
	text := "# Written by NeroNet: room for the UDP sockets of the tunnels.\n" + strings.Join(lines, "\n") + "\n"
	if err := os.WriteFile(q.conf, []byte(text), 0o644); err != nil { //nolint:gosec // read by everybody, like the others there
		return err
	}
	for _, line := range lines {
		name, size, _ := strings.Cut(strings.TrimPrefix(line, "net.core."), "=")
		if err := os.WriteFile(filepath.Join(q.dir, name), []byte(size), 0o644); err != nil { //nolint:gosec // exists already
			return err
		}
	}
	return nil
}

// command is what a person with those rights can type instead, or nothing when all is well.
func (q queues) command() string {
	lines := q.settings()
	if lines == nil {
		return ""
	}
	return "printf '%s\\n' " + strings.Join(lines, " ") + " | sudo tee " + q.conf + " && sudo sysctl -p " + q.conf
}
