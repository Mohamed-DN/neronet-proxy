//go:build !linux

package desk

import "os/exec"

func tie(*exec.Cmd) {}
