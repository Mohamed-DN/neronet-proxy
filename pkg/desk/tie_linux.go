package desk

import (
	"os/exec"
	"syscall"
)

// tie makes a window go away with this program, also when it is killed: one that stays says what is no longer true. The
// signal comes when the thread that started it ends, so run keeps that thread.
func tie(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM} }
