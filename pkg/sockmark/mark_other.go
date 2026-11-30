//go:build !linux

package sockmark

import "syscall"

// Only Linux has a packet mark; elsewhere the mark is not applied.
func setMark(syscall.RawConn, uint32) error { return nil }
