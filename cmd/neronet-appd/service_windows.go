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

// uninstall stops and removes the service, then what the service left in the system: the kill switch filters
// (persistent: with the service gone nothing else would ever remove them, and the computer would stay shut off
// from every network) and the mesh-name rule. It is safe to run again, and runs the rest even when the service
// is already gone. Two switches serve the installer:
//
//	-keep-filters  leave the filters, for an upgrade: the next version of the program (same path, so the same
//	               application id in the filters) starts under the stored mode, and the computer is never
//	               unprotected in between
//	-purge-state   delete the state directory too (keys, the sign-in, the stored netmap, the log); without it
//	               the next install picks the sign-in up again
func uninstall(args []string) error {
	fs, c, _ := newFlags("neronet-appd uninstall")
	keepFilters := fs.Bool("keep-filters", false, "leave the kill switch filters in place (an upgrade)")
	purge := fs.Bool("purge-state", false, "also delete the state directory (keys, sign-in, log)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	stateDir := *c.stateDir
	m, s, err := openService(windows.SERVICE_STOP | windows.SERVICE_QUERY_STATUS | windows.SERVICE_QUERY_CONFIG | windows.DELETE)
	switch {
	case err == nil:
		defer m.Disconnect()
		defer s.Close()
		// The state directory is where the installed service was told to keep it, which is not the default
		// when `install` was given -state-dir.
		if cfg, cerr := s.Config(); cerr == nil {
			if dir, ok := stateDirOf(cfg.BinaryPathName); ok {
				stateDir = dir
			}
		}
		if st, qerr := s.Query(); qerr == nil && st.State != svc.Stopped {
			_, _ = s.Control(svc.Stop)
			_ = waitState(s, svc.Stopped)
		}
		if err := s.Delete(); err != nil {
			return err
		}
		fmt.Printf("service %s removed\n", serviceName)
	case errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST):
		fmt.Printf("service %s is not installed\n", serviceName)
	default:
		return err
	}
	if err := clientcore.RemoveMeshNameRules(); err != nil {
		fmt.Fprintf(os.Stderr, "neronet-appd: the mesh name rule could not be removed: %v\n", err)
	}
	if *keepFilters {
		fmt.Println("kill switch filters kept")
	} else {
		if err := (&killswitch.WFP{}).Disarm(""); err != nil {
			return fmt.Errorf("the service is removed but its kill switch filters could not be: %w", err)
		}
		fmt.Println("kill switch filters removed")
	}
	if *purge {
		if err := purgeStateDir(stateDir); err != nil {
			return err
		}
		fmt.Printf("state directory %s removed\n", stateDir)
	}
	return nil
}

// stateDirOf reads the state directory out of the command line the service is registered with.
func stateDirOf(commandLine string) (string, bool) {
	args, err := windows.DecomposeCommandLine(commandLine)
	if err != nil {
		return "", false
	}
	for i, a := range args {
		if (a == "-state-dir" || a == "--state-dir") && i+1 < len(args) {
			return args[i+1], true
		}
		if v, ok := strings.CutPrefix(a, "-state-dir="); ok {
			return v, true
		}
	}
	return "", false
}

// purgeStateDir deletes the state directory. A directory is only deleted when it is clearly the app's own
// place: an absolute path at least three levels down (never a drive, never ProgramData itself).
func purgeStateDir(dir string) error {
	dir = filepath.Clean(dir)
	if !filepath.IsAbs(dir) || len(strings.Split(strings.Trim(dir, `\`), `\`)) < 3 {
		return fmt.Errorf("refusing to delete %q: not a directory of the app's own", dir)
	}
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("delete %s: %w", dir, err)
	}
	// NeroNet\ is the parent the app made; it goes too when it is empty.
	if filepath.Base(filepath.Dir(dir)) == "NeroNet" {
		_ = os.Remove(filepath.Dir(dir))
	}
	return nil
}
