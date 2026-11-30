//go:build windows

package transport

func peerGoneErrno() error { return wsaConnReset }
