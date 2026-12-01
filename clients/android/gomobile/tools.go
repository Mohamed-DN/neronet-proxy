//go:build tools

// Keeps what gomobile bind needs in go.mod: its own bind package, and the package it binds.
package tools

import (
	_ "github.com/sovereign/proxy/v4/pkg/mobile"
	_ "golang.org/x/mobile/bind"
)
