//go:build darwin

// neronet-appd on macOS is the NeroNet app's service (ADR 0040): the core of pkg/clientcore with its local
// API on a private unix socket (peer credentials by LOCAL_PEERCRED), the node agent's own tunnel on a utun
// device, mesh names through /etc/resolver and a pf kill switch. It runs as a launchd daemon.
//
//	sudo neronet-appd install -control-url URL [-owner-uid N] [flags]   copy the program, create the group, write and load the launchd job
//	sudo neronet-appd uninstall [-purge-state]                          stop it, remove the job, the program, the group, the resolver files and the pf anchor
//	neronet-appd run [flags]                                            in this terminal, as root, until Ctrl+C
//
// The launchd job runs `neronet-appd run` with the flags `install` was given.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/pkg/clientcore"
	"github.com/sovereign/proxy/v4/pkg/config"
	"github.com/sovereign/proxy/v4/pkg/killswitch"
)

const (
	daemonLabel  = "com.neronet.app"
	plistPath    = "/Library/LaunchDaemons/com.neronet.app.plist"
	installDir   = "/usr/local/libexec/neronet-app"
	installedBin = installDir + "/neronet-appd"
	logPath      = "/var/log/neronet-app.log"
	stateRoot    = "/Library/Application Support/NeroNet"
	defaultState = stateRoot + "/app"
	// Not /var/run: that directory is writable by its group (daemon), and the transport refuses a run
	// directory below one that others can write. The state root is made 0755 so that the person can
	// reach their own socket directory; the state directory inside it is 0700.
	defaultRunDir = stateRoot + "/run"
)

type darwinFlags struct {
	runDir    *string
	ownerUID  *int
	admitRoot *bool
	resume    *bool
}

func newFlags(name string) (*flag.FlagSet, *common, *darwinFlags) {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	c := bindCommon(fs, defaultState, "tun", "")
	d := &darwinFlags{
		runDir:    config.BindStringFlag(fs, "run-dir", "NERONET_APP_RUN_DIR", defaultRunDir, "Directory, owned by root and not writable by others, that holds the owner socket directory (made if missing)"),
		ownerUID:  config.BindIntFlag(fs, "owner-uid", "NERONET_APP_OWNER_UID", -1, "The user the installation belongs to; only that user may control it. install: default the user who ran sudo"),
		admitRoot: config.BindBoolFlag(fs, "admit-root", "NERONET_APP_ADMIT_ROOT", false, "Also admit root to the local API"),
		resume:    config.BindBoolFlag(fs, "resume", "NERONET_APP_RESUME", true, "Bring the tunnel up again at start if it was up when the service last stopped (not after the person's own disconnect)"),
	}
	return fs, c, d
}

func usage() {
	fmt.Fprintln(os.Stderr, "usage: neronet-appd install -control-url URL [-owner-uid N] [flags] | uninstall [-purge-state] | run [flags]")
	os.Exit(2)
}

func main() {
	if len(os.Args) < 2 {
		usage()
	}
	var err error
	switch os.Args[1] {
	case "install":
		err = install(os.Args[2:])
	case "uninstall":
		err = uninstall(os.Args[2:])
	case "run":
		err = run(os.Args[2:])
	default:
		usage()
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "neronet-appd: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	fs, c, d := newFlags("neronet-appd")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("the service must run as root (it creates the utun device, the resolver files and the pf rules)")
	}
	if *c.dataplane == "tun" {
		// Before any socket is opened: the kill switch tells the service's traffic by its group, so the
		// process takes that group itself (launchd's GroupName sets only the effective one) and every
		// socket it opens afterwards carries it.
		gid, err := serviceGroupID()
		if err != nil {
			return err
		}
		if err := syscall.Setgid(gid); err != nil {
			return fmt.Errorf("taking the group %s: %w", killswitch.ServiceGroup, err)
		}
		clientcore.MarkServiceSockets()
	}
	owner := uint32(os.Geteuid())
	if *d.ownerUID >= 0 {
		owner = uint32(*d.ownerUID)
	}
	if err := os.MkdirAll(stateRoot, 0o755); err != nil {
		return err
	}
	if err := os.Chmod(stateRoot, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(*d.runDir, 0o755); err != nil {
		return err
	}
	core, tunnel, err := c.build()
	if err != nil {
		return err
	}
	if *d.resume {
		core.EnableResume()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go core.Run(ctx)
	go core.Resume(ctx)
	tr := clientcore.UnixTransport{RunDir: *d.runDir, OwnerUID: owner, AdmitRoot: *d.admitRoot}
	log.Printf("neronet-appd: local API on %s for uid %d", tr.SocketPath(), owner)
	err = clientcore.NewServer(core, tr).Serve(ctx)
	_ = tunnel.Down(context.Background())
	log.Printf("neronet-appd: stopped")
	return err
}

func sh(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// serviceGroupID is the id of the service group in the directory service (the pure-Go os/user does not read it).
func serviceGroupID() (int, error) {
	out, err := sh("/usr/bin/dscl", ".", "-read", "/Groups/"+killswitch.ServiceGroup, "PrimaryGroupID")
	if err != nil {
		return 0, fmt.Errorf("the group %s does not exist: run neronet-appd install", killswitch.ServiceGroup)
	}
	f := strings.Fields(out)
	if len(f) != 2 {
		return 0, fmt.Errorf("unexpected answer for the group id of %s: %q", killswitch.ServiceGroup, out)
	}
	return strconv.Atoi(f[1])
}

// ensureGroup makes the group the service runs under, with a free id in the range macOS leaves to services.
func ensureGroup() error {
	if _, err := sh("/usr/bin/dscl", ".", "-read", "/Groups/"+killswitch.ServiceGroup, "PrimaryGroupID"); err == nil {
		return nil
	}
	out, err := sh("/usr/bin/dscl", ".", "-list", "/Groups", "PrimaryGroupID")
	if err != nil {
		return err
	}
	taken := map[int]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 {
			if n, err := strconv.Atoi(f[1]); err == nil {
				taken[n] = true
			}
		}
	}
	gid := 0
	for n := 350; n < 400; n++ {
		if !taken[n] {
			gid = n
			break
		}
	}
	if gid == 0 {
		return errors.New("no free group id between 350 and 399")
	}
	g := "/Groups/" + killswitch.ServiceGroup
	for _, step := range [][]string{
		{".", "-create", g},
		{".", "-create", g, "PrimaryGroupID", strconv.Itoa(gid)},
		{".", "-create", g, "RealName", "NeroNet App service"},
		{".", "-create", g, "Password", "*"},
	} {
		if _, err := sh("/usr/bin/dscl", step...); err != nil {
			return err
		}
	}
	return nil
}

// safeDir is nil for a directory of root that nobody else can write.
func safeDir(dir string) error {
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	st, _ := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || st == nil || st.Uid != 0 || fi.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("%s is not a directory of root that others cannot write; the service would run a program from it as root", dir)
	}
	return nil
}

// installProgram copies this program where a root job may safely run it from: a directory of root that
// nobody else can write.
func installProgram() error {
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		return err
	}
	for _, d := range []string{"/usr/local", "/usr/local/libexec", installDir} {
		if err := safeDir(d); err != nil {
			return err
		}
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	if self, err = filepath.EvalSymlinks(self); err != nil {
		return err
	}
	if self == installedBin {
		return nil
	}
	src, err := os.Open(self)
	if err != nil {
		return err
	}
	defer src.Close()
	tmp := installedBin + ".new"
	dst, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		_ = dst.Close()
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	if err := os.Chown(tmp, 0, 0); err != nil {
		return err
	}
	return os.Rename(tmp, installedBin)
}

func bootout() {
	_, _ = sh("/bin/launchctl", "bootout", "system/"+daemonLabel)
	// bootout can return before the process is gone.
	for i := 0; i < 100; i++ {
		if _, err := sh("/bin/launchctl", "print", "system/"+daemonLabel); err != nil {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func install(args []string) error {
	fs, c, d := newFlags("neronet-appd install")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("install needs root: run it with sudo")
	}
	if *c.controlURL == "" {
		return errors.New("-control-url is required")
	}
	owner := *d.ownerUID
	if owner < 0 {
		if s, err := strconv.Atoi(os.Getenv("SUDO_UID")); err == nil && s > 0 {
			owner = s
		}
	}
	if owner < 0 {
		return errors.New("whose installation is this? run install with sudo from the person's account, or pass -owner-uid")
	}
	if err := ensureGroup(); err != nil {
		return fmt.Errorf("creating the service group: %w", err)
	}
	if err := installProgram(); err != nil {
		return fmt.Errorf("installing the program: %w", err)
	}
	jobArgs := []string{installedBin, "run"}
	fs.Visit(func(f *flag.Flag) {
		if f.Name != "owner-uid" {
			jobArgs = append(jobArgs, "-"+f.Name+"="+f.Value.String())
		}
	})
	jobArgs = append(jobArgs, "-owner-uid="+strconv.Itoa(owner))
	text := plistText(daemonLabel, jobArgs, killswitch.ServiceGroup, logPath)
	tmp := plistPath + ".new"
	if err := os.WriteFile(tmp, []byte(text), 0o644); err != nil {
		return err
	}
	if err := os.Chown(tmp, 0, 0); err != nil {
		return err
	}
	bootout()
	if err := os.Rename(tmp, plistPath); err != nil {
		return err
	}
	if _, err := sh("/bin/launchctl", "bootstrap", "system", plistPath); err != nil {
		return err
	}
	fmt.Printf("neronet-appd: installed %s for uid %d; the daemon is loaded (log %s)\n", daemonLabel, owner, logPath)
	return nil
}

func uninstall(args []string) error {
	fs := flag.NewFlagSet("neronet-appd uninstall", flag.ContinueOnError)
	purge := fs.Bool("purge-state", false, "Also delete the keys and state of the installation (the sign-in is lost)")
	stateDir := fs.String("state-dir", defaultState, "Where the installation keeps its state (the pf reference is in it)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("uninstall needs root: run it with sudo")
	}
	bootout()
	var errs []error
	// A service stopped cleanly removed these itself; this is for one that was killed or never ran.
	errs = append(errs, clientcore.RemoveHostLeftovers(*stateDir))
	for _, p := range []string{plistPath, plistPath + ".new", logPath, installedBin, installedBin + ".new"} {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			errs = append(errs, err)
		}
	}
	_ = os.Remove(installDir)
	_ = os.RemoveAll(defaultRunDir)
	if _, err := sh("/usr/bin/dscl", ".", "-read", "/Groups/"+killswitch.ServiceGroup); err == nil {
		if _, err := sh("/usr/bin/dscl", ".", "-delete", "/Groups/"+killswitch.ServiceGroup); err != nil {
			errs = append(errs, err)
		}
	}
	if *purge {
		errs = append(errs, os.RemoveAll(stateRoot))
	}
	if err := errors.Join(errs...); err != nil {
		return err
	}
	fmt.Println("neronet-appd: uninstalled")
	return nil
}
