//go:build windows

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/killswitch"
)

// handler is the service the Service Control Manager runs.
type handler struct{}

func (h *handler) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	status <- svc.Status{State: svc.StartPending}
	// The flags are those `install` stored in the service's command line, which is where a service's
	// arguments come from; the arguments of the Start call are not used.
	fs, c, _ := newFlags("neronet-appd")
	_ = fs.Parse(os.Args[1:])
	if err := ensureProtectedDir(*c.stateDir); err == nil {
		if lf, err := os.OpenFile(filepath.Join(*c.stateDir, "service.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
			defer lf.Close()
			log.SetOutput(lf)
			// A panic is written to the standard error, which a service does not have: without this the
			// log ends in silence when the process dies.
			_ = windows.SetStdHandle(windows.STD_ERROR_HANDLE, windows.Handle(lf.Fd()))
			os.Stderr = lf
		}
	}
	r, err := setup(os.Args[1:])
	if err != nil {
		log.Printf("neronet-appd: cannot start: %v", err)
		status <- svc.Status{State: svc.Stopped}
		return false, 1
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- r.serve(ctx) }()
	status <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	log.Printf("neronet-appd: running (GOGC=%q GODEBUG=%q)", os.Getenv("GOGC"), os.Getenv("GODEBUG"))
	for {
		select {
		case c := <-req:
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				cancel()
				select {
				case <-done:
				case <-time.After(15 * time.Second):
				}
				_ = r.tunnel.Down(context.Background())
				log.Printf("neronet-appd: stopped")
				status <- svc.Status{State: svc.Stopped}
				return false, 0
			}
		case err := <-done:
			// The API stopped by itself (the pipe could not be created, or was closed): without it nothing
			// can control the service, so it goes down rather than run unreachable.
			log.Printf("neronet-appd: the local API ended: %v", err)
			_ = r.tunnel.Down(context.Background())
			status <- svc.Status{State: svc.Stopped}
			return false, 1
		}
	}
}

// stateDirSDDL is the security descriptor of the state directory: SYSTEM and Administrators, nothing inherited.
const stateDirSDDL = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

// ensureProtectedDir creates the state directory (keys, stored netmap, log) and restricts it to SYSTEM and
// Administrators. A directory made by a service would otherwise keep the readable ProgramData default.
func ensureProtectedDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	sd, err := windows.SecurityDescriptorFromString(stateDirSDDL)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("restrict %s: %w", dir, err)
	}
	return nil
}

// underProgramFiles reports whether path is below a Program Files directory, which only administrators
// can write.
func underProgramFiles(path string) bool {
	p := strings.ToLower(filepath.Clean(path))
	for _, env := range []string{"ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"} {
		root := strings.ToLower(filepath.Clean(os.Getenv(env)))
		if root != "." && strings.HasPrefix(p, root+`\`) {
			return true
		}
	}
	return false
}

func install(args []string) error {
	fs, c, w := newFlags("neronet-appd install")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *c.controlURL == "" {
		return errors.New("-control-url is required")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	if exe, err = filepath.EvalSymlinks(exe); err != nil {
		return err
	}
	if !*w.unsafePath && !underProgramFiles(exe) {
		return fmt.Errorf("%s is not under Program Files: the service runs as SYSTEM, so the program must be where only administrators can write (or pass -allow-any-install-path)", exe)
	}
	if *c.dataplane == "tun" {
		if _, err := os.Stat(filepath.Join(filepath.Dir(exe), "wintun.dll")); err != nil {
			return fmt.Errorf("wintun.dll is not next to %s: the tunnel needs it (https://www.wintun.net/)", exe)
		}
	}
	owner := *w.ownerSID
	if owner == "" {
		if owner, err = clientcore.CurrentUserSID(); err != nil {
			return err
		}
	}
	if _, err := clientcore.PipeSDDL(owner); err != nil {
		return err
	}
	// The command line of the service: every flag given here, and the owner always.
	var svcArgs []string
	fs.Visit(func(f *flag.Flag) {
		if f.Name != "owner-sid" && f.Name != "allow-any-install-path" {
			svcArgs = append(svcArgs, "-"+f.Name, f.Value.String())
		}
	})
	svcArgs = append(svcArgs, "-owner-sid", owner)

	m, err := mgr.Connect()
	if err != nil {
		return fmt.Errorf("cannot connect to the service manager (run as Administrator): %w", err)
	}
	defer m.Disconnect()
	s, err := m.CreateService(serviceName, exe, mgr.Config{
		DisplayName: serviceDisplayName, Description: serviceDescription, StartType: mgr.StartAutomatic,
	}, svcArgs...)
	if err != nil {
		return fmt.Errorf("cannot create the service: %w", err)
	}
	defer s.Close()
	fmt.Printf("service %s installed for %s\n", serviceName, owner)
	return nil
}

func openService(access uint32) (*mgr.Mgr, *mgr.Service, error) {
	m, err := mgr.Connect()
	if err != nil {
		return nil, nil, fmt.Errorf("cannot connect to the service manager (run as Administrator): %w", err)
	}
	h, err := windows.OpenService(m.Handle, windows.StringToUTF16Ptr(serviceName), access)
	if err != nil {
		m.Disconnect()
		return nil, nil, fmt.Errorf("service %s: %w", serviceName, err)
	}
	return m, &mgr.Service{Name: serviceName, Handle: h}, nil
}

func startService() error {
	m, s, err := openService(windows.SERVICE_START | windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if err := s.Start(); err != nil {
		return err
	}
	return waitState(s, svc.Running)
}

func stopService() error {
	m, s, err := openService(windows.SERVICE_STOP | windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if _, err := s.Control(svc.Stop); err != nil {
		return err
	}
	return waitState(s, svc.Stopped)
}

func waitState(s *mgr.Service, want svc.State) error {
	deadline := time.Now().Add(30 * time.Second)
	for {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == want {
			return nil
		}
		if want == svc.Running && st.State == svc.Stopped {
			return errors.New("the service stopped right after it started; see service.log in its state directory")
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("the service did not reach the state %d in 30 s", want)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func uninstall() error {
	m, s, err := openService(windows.SERVICE_STOP | windows.SERVICE_QUERY_STATUS | windows.DELETE)
	if err != nil {
		return err
	}
	defer m.Disconnect()
	defer s.Close()
	if st, err := s.Query(); err == nil && st.State != svc.Stopped {
		_, _ = s.Control(svc.Stop)
		_ = waitState(s, svc.Stopped)
	}
	if err := s.Delete(); err != nil {
		return err
	}
	fmt.Printf("service %s removed\n", serviceName)
	// The lockdown filters are persistent: with the service gone nothing would ever remove them, and the
	// computer would stay shut off from every network.
	if err := (&killswitch.WFP{}).Disarm(""); err != nil {
		return fmt.Errorf("the service is removed but its kill switch filters could not be: %w", err)
	}
	fmt.Println("kill switch filters removed")
	return nil
}
