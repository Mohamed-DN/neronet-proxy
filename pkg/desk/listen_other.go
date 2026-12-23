//go:build !linux

package desk

import (
	"context"
	"errors"
	"net"
	"net/netip"
)

var errPlatform = errors.New("sharing a screen works on Linux only for now")

func listen(context.Context, string, uint16) (net.Listener, int, error) { return nil, 0, errPlatform }

func overlay(string) (int, netip.Addr, error) { return 0, netip.Addr{}, errPlatform }
