//go:build !windows

package main

import (
	"errors"
	"net"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
)

func dialService(socket string, serviceUID int, _ string) (net.Conn, error) {
	if socket == "" {
		return nil, errors.New("-socket is required")
	}
	return clientcore.DialUnix(socket, uint32(serviceUID))
}
