//go:build !windows

package transport

import "syscall"

func peerGoneErrno() error { return syscall.ECONNRESET }
