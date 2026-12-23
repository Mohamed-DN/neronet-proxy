//go:build !linux

package desk

import (
	"io/fs"
	"os/exec"
)

func tie(*exec.Cmd) {}

func mine(fs.FileInfo) bool { return true }
