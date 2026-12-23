//go:build !linux

package udp

import "golang.zx2c4.com/wireguard/conn"

func allowFragments(conn.Bind) bool { return false }

func tooBigForBatch(error) bool { return false }
