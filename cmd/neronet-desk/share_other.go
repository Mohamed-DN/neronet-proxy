//go:build !linux

package main

import (
	"context"
	"errors"

	"github.com/sovereign/proxy/v4/pkg/desk"
)

func share(context.Context, desk.Config) error {
	return errors.New("only on Linux a screen server is started by itself: give -screen")
}
