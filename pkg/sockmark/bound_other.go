//go:build !windows && !darwin

package sockmark

import "syscall"

// Elsewhere the packet mark (Linux) or the protection of the system (Android) keeps the service's sockets out of the
// tunnel; nothing is tied to an interface.
func bindSocket(syscall.RawConn, string, string, uint32) error { return nil }

func bindOne(any, uint32) error { return nil }
