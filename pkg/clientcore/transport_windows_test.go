//go:build windows

package clientcore

import (
	"fmt"
	"io"
	"math/rand"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func testPipeName() string { return fmt.Sprintf(`\\.\pipe\neronet-test-%d`, rand.Int63()) }

// serve accepts one connection and runs Authorize on it, then echoes one line.
func serveOnce(t *testing.T, tr PipeTransport) (name string, result chan error) {
	t.Helper()
	ln, err := tr.Listen()
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	result = make(chan error, 1)
	go func() {
		c, err := ln.Accept()
		if err != nil {
			result <- err
			return
		}
		defer c.Close()
		if _, err := tr.Authorize(c); err != nil {
			result <- err
			return
		}
		buf := make([]byte, 5)
		if _, err := io.ReadFull(c, buf); err != nil {
			result <- err
			return
		}
		_, err = c.Write(buf)
		result <- err
	}()
	return tr.path(), result
}

func TestPipeOwnerIsAdmittedAndEchoes(t *testing.T) {
	me, err := CurrentUserSID()
	if err != nil {
		t.Fatal(err)
	}
	tr := PipeTransport{Name: testPipeName(), OwnerSID: me}
	name, result := serveOnce(t, tr)
	c, err := DialPipe(name, me)
	if err != nil {
		t.Fatalf("owner could not open the pipe: %v", err)
	}
	defer c.Close()
	if _, err := c.Write([]byte("hello")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 5)
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "hello" {
		t.Fatalf("echo: %q %v", buf, err)
	}
	if err := <-result; err != nil {
		t.Fatalf("server: %v", err)
	}
}

func TestPipePeerOfAnotherUserIsRefusedByTheSecondCheck(t *testing.T) {
	me, err := CurrentUserSID()
	if err != nil {
		t.Fatal(err)
	}
	// The DACL is wide open here; the owner is somebody else. Only the peer check can refuse this process.
	tr := PipeTransport{Name: testPipeName(), OwnerSID: "S-1-5-21-1111111111-2222222222-3333333333-1999", testOpen: true}
	name, result := serveOnce(t, tr)
	c, err := DialPipe(name, me)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("hello"))
	err = <-result
	if err == nil || !strings.Contains(err.Error(), "not the owner") {
		t.Fatalf("a peer that is not the owner was not refused: %v", err)
	}
}

func TestDialPipeRefusesAPipeNotServedByTheService(t *testing.T) {
	me, err := CurrentUserSID()
	if err != nil {
		t.Fatal(err)
	}
	tr := PipeTransport{Name: testPipeName(), OwnerSID: me}
	name, _ := serveOnce(t, tr)
	// This process serves it, as an ordinary user: a client that expects SYSTEM must not talk to it.
	if me == sidSystem {
		t.Skip("running as SYSTEM")
	}
	if c, err := DialPipe(name, ""); err == nil {
		c.Close()
		t.Fatal("a pipe served by a user was taken for the service")
	}
}

func TestListenRefusesAPipeThatAlreadyExists(t *testing.T) {
	me, _ := CurrentUserSID()
	tr := PipeTransport{Name: testPipeName(), OwnerSID: me}
	ln, err := tr.Listen()
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	if ln2, err := tr.Listen(); err == nil {
		ln2.Close()
		t.Fatal("a second listener took over a pipe that exists")
	}
}

func TestListenRefusesSystemAsOwner(t *testing.T) {
	if _, err := (PipeTransport{Name: testPipeName(), OwnerSID: sidSystem}).Listen(); err == nil {
		t.Fatal("SYSTEM accepted as the owner of an installation")
	}
}

func TestPipeACLIsWhatWeWrote(t *testing.T) {
	me, _ := CurrentUserSID()
	tr := PipeTransport{Name: testPipeName(), OwnerSID: me}
	ln, err := tr.Listen()
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	// Open the pipe's own security descriptor through a handle to it, as another tool would.
	// An instance must be waiting for a client before the pipe can be opened at all.
	go func() {
		if c, err := ln.Accept(); err == nil {
			c.Close()
		}
	}()
	p16, _ := windows.UTF16PtrFromString(tr.path())
	var h windows.Handle
	for i := 0; i < 50; i++ {
		h, err = windows.CreateFile(p16, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_EXISTING, 0, 0)
		if err != windows.ERROR_PIPE_BUSY {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("cannot read the pipe's security: %v", err)
	}
	defer windows.CloseHandle(h)
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	s := sd.String()
	if strings.Contains(s, ";;;WD)") || strings.Contains(s, ";;;BA)") || strings.Contains(s, ";;;BU)") || strings.Contains(s, ";;;AU)") {
		t.Fatalf("the pipe admits a group: %s", s)
	}
	// SDDL writes the built-in administrator (RID 500) as LA.
	meInSDDL := ";;;" + me + ")"
	if strings.HasSuffix(me, "-500") {
		meInSDDL = ";;;LA)"
	}
	if !strings.Contains(s, ";;;SY)") || !strings.Contains(s, meInSDDL) {
		t.Fatalf("the pipe does not name SYSTEM and the owner: %s", s)
	}
}
