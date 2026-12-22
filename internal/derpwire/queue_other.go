//go:build !linux

package derpwire

import "net"

func limitUnread(net.Conn, int) {}
func limitUnsent(net.Conn, int) {}
