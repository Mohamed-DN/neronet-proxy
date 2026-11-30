//go:build windows

package main

import (
	"net"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
)

// dialService opens the service's named pipe and checks that the process serving it runs as the service
// account (SYSTEM unless -service-sid says otherwise).
func dialService(pipe string, _ int, serviceSID string) (net.Conn, error) {
	return clientcore.DialPipe(pipe, serviceSID)
}
