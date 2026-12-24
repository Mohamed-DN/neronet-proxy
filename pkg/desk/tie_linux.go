package desk

import (
	"io/fs"
	"os"
	"os/exec"
	"syscall"
)

// tie makes a window go away with this program, also when it is killed: one that stays says what is no longer true. The
// signal comes when the thread that started it ends, so run keeps that thread.
func tie(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM} }

// asItIs opens a file without following a link in its place, and without waiting at a pipe.
const asItIs = syscall.O_NOFOLLOW | syscall.O_NONBLOCK

// mine says whether only this account can read and change a file.
func mine(info fs.FileInfo) bool {
	return int(info.Sys().(*syscall.Stat_t).Uid) == os.Getuid() && info.Mode().Perm()&0o077 == 0
}
