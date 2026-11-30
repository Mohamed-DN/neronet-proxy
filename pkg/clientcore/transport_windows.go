//go:build windows

package clientcore

import (
	"errors"
	"fmt"
	"net"
	"time"

	"golang.org/x/sys/windows"
	"golang.zx2c4.com/wireguard/ipc/namedpipe"
)

// PipeTransport serves the local API on a named pipe that only the installation's owner and SYSTEM can
// open. It is never a TCP listener, and not reachable from another machine (the pipe is created with
// FILE_PIPE_REJECT_REMOTE_CLIENTS by the library).
//
// Three layers, none of which relies on the others:
//
//   - The first instance of the pipe is created with FILE_CREATE: if a pipe of that name already exists
//     (somebody got there first) the service does not start, rather than serving on a pipe it does not own.
//   - The pipe's DACL names SYSTEM and the owner only (PipeSDDL). Another user, an administrator included,
//     is refused by the system at the open.
//   - After the connection, the process on the other end is looked up (GetNamedPipeClientProcessId) and its
//     token's user must be the owner or SYSTEM. The client opens the pipe at the anonymous impersonation
//     level, so the service cannot impersonate it and the check is by process; a process id can be reused,
//     which is why this layer is the second one and not the first.
type PipeTransport struct {
	// Name is the pipe path; empty selects PipeName.
	Name string
	// OwnerSID is the user the installation belongs to, in string form. Empty selects the user of the
	// process, which is refused when that is SYSTEM: the service must be told whose it is.
	OwnerSID string
	// testOpen widens the pipe's DACL to everyone, so that tests can show the peer check alone refusing.
	testOpen bool
}

func (t PipeTransport) path() string {
	if t.Name == "" {
		return PipeName
	}
	return t.Name
}

func processUser(h windows.Handle) (*windows.SID, error) {
	var tok windows.Token
	if err := windows.OpenProcessToken(h, windows.TOKEN_QUERY, &tok); err != nil {
		return nil, err
	}
	defer tok.Close()
	u, err := tok.GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid.Copy()
}

func pidUser(pid uint32) (*windows.SID, error) {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return nil, err
	}
	defer windows.CloseHandle(h)
	return processUser(h)
}

// CurrentUserSID is the SID of the user running this process, as a string.
func CurrentUserSID() (string, error) {
	sid, err := processUser(windows.CurrentProcess())
	if err != nil {
		return "", err
	}
	return sid.String(), nil
}

func (t PipeTransport) owner() (string, error) {
	if t.OwnerSID != "" {
		return t.OwnerSID, nil
	}
	return CurrentUserSID()
}

// Listen creates the pipe.
func (t PipeTransport) Listen() (net.Listener, error) {
	owner, err := t.owner()
	if err != nil {
		return nil, fmt.Errorf("clientcore: cannot tell whose installation this is: %w", err)
	}
	sddl, err := PipeSDDL(owner)
	if err != nil {
		return nil, err
	}
	if t.testOpen {
		sddl = "D:P(A;;GA;;;WD)"
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, fmt.Errorf("clientcore: security descriptor: %w", err)
	}
	cfg := namedpipe.ListenConfig{SecurityDescriptor: sd, InputBufferSize: 64 << 10, OutputBufferSize: 64 << 10}
	ln, err := cfg.Listen(t.path())
	if err != nil {
		return nil, fmt.Errorf("clientcore: cannot create the pipe %s (is another service already using it?): %w", t.path(), err)
	}
	return ln, nil
}

type handled interface{ Handle() windows.Handle }

// Authorize admits a connection only if the process on the other end runs as the owner or as SYSTEM.
func (t PipeTransport) Authorize(conn net.Conn) (Peer, error) {
	h, ok := conn.(handled)
	if !ok {
		return Peer{}, errors.New("clientcore: not a pipe connection")
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(h.Handle(), &pid); err != nil || pid == 0 {
		return Peer{}, errors.New("clientcore: cannot establish the peer process")
	}
	sid, err := pidUser(pid)
	if err != nil {
		return Peer{}, fmt.Errorf("clientcore: cannot establish the peer user: %w", err)
	}
	owner, err := t.owner()
	if err != nil {
		return Peer{}, err
	}
	s := sid.String()
	if s != owner && s != sidSystem {
		return Peer{}, errors.New("clientcore: peer is not the owner")
	}
	return Peer{PID: int32(pid), SID: s}, nil
}

// DialPipe opens the service's pipe and checks who serves it before anything is said: the process on the
// other end must run as serviceSID (SYSTEM, "" selects it). A pipe somebody else created under that name
// is refused, so a client never hands its commands (a sign-in code, a choice of exit) to an impostor.
func DialPipe(path, serviceSID string) (net.Conn, error) {
	if path == "" {
		path = PipeName
	}
	if serviceSID == "" {
		serviceSID = sidSystem
	}
	conn, err := namedpipe.DialTimeout(path, 5*time.Second)
	if err != nil {
		return nil, err
	}
	h, ok := conn.(handled)
	if !ok {
		_ = conn.Close()
		return nil, errors.New("clientcore: not a pipe connection")
	}
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(h.Handle(), &pid); err != nil || pid == 0 {
		_ = conn.Close()
		return nil, errors.New("clientcore: cannot establish the process serving the pipe")
	}
	sid, err := pidUser(pid)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("clientcore: cannot establish who serves the pipe: %w", err)
	}
	if sid.String() != serviceSID {
		_ = conn.Close()
		return nil, errors.New("clientcore: the pipe is served by somebody other than the service")
	}
	return conn, nil
}
