//go:build !windows

package serversetup

import "os/exec"

func hideWindow(*exec.Cmd) {}
