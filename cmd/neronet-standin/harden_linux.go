package main

import "golang.org/x/sys/unix"

// noDumps keeps what was opened out of core files, and away from other programs of the same user.
func noDumps() {
	_ = unix.Setrlimit(unix.RLIMIT_CORE, &unix.Rlimit{})
	_ = unix.Prctl(unix.PR_SET_DUMPABLE, 0, 0, 0, 0)
}
