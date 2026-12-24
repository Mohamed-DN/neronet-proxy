//go:build !linux

package desk

import (
	"io/fs"
	"os/exec"
)

func tie(*exec.Cmd) {}

const asItIs = 0

func mine(fs.FileInfo) bool { return true }
