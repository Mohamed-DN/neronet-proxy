//go:build darwin

package clientcore

import (
	"errors"
	"net"

	"golang.org/x/sys/unix"
)

// peerOf reads the kernel's record of who is on the other end of a unix connection: LOCAL_PEERCRED, the
// credentials the peer had when it connected (what getpeereid(3) returns), and LOCAL_PEERPID. Both are
// set by the kernel; the peer cannot forge them.
func peerOf(conn net.Conn) (Peer, error) {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return Peer{}, errors.New("clientcore: not a unix connection")
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return Peer{}, err
	}
	var cred *unix.Xucred
	var pid int
	var cerr, perr error
	if err := raw.Control(func(fd uintptr) {
		cred, cerr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		pid, perr = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
	}); err != nil {
		return Peer{}, err
	}
	if cerr != nil {
		return Peer{}, cerr
	}
	p := Peer{UID: cred.Uid}
	if cred.Ngroups > 0 {
		p.GID = cred.Groups[0]
	}
	if perr == nil {
		p.PID = int32(pid)
	}
	return p, nil
}
