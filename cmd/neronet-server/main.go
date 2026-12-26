// neronet-server installs and looks after a NeroNet server. Opened, it shows a guide in the browser: which name, which
// account, and it does the rest (ADR 0054).
package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"html"
	"log"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/sovereign/proxy/v4/pkg/serversetup"
)

// Set by the release build: the version, and the images of that version by digest, so that the signature on this
// program covers them too.
var (
	version = "v0.0.0-dev"
	images  = ""
)

func main() {
	log.SetFlags(0)
	if err := run(); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run() error {
	dir := flag.String("dir", defaultDir(), "folder of the server's files")
	remote := flag.Bool("from-another-computer", false, "let a browser on another computer open the guide, with the address printed here")
	noBrowser := flag.Bool("no-browser", false, "print the address of the guide instead of opening it")
	project := flag.String("project", serversetup.Project, "name of the server in the container engine, to try one out beside another")
	flag.Parse()
	if flag.NArg() > 0 {
		return fmt.Errorf("neronet-server takes no %q: open it without anything and follow the guide", flag.Arg(0))
	}

	if strings.HasSuffix(*project, "-2") {
		return fmt.Errorf("a server cannot be called %q: the next version of one called %q takes that name while it is tried", *project, strings.TrimSuffix(*project, "-2"))
	}

	img, err := imagesOf(version, images)
	if err != nil {
		return err
	}
	hold, err := serversetup.Take(*dir)
	if errors.Is(err, serversetup.ErrOpenAlready) {
		return showAgain(serversetup.OpenAt(*dir), *remote, *noBrowser)
	}
	if err != nil {
		return fmt.Errorf("the folder %s cannot be kept for this program alone. On a network drive that is not possible: choose a folder of this computer with -dir: %w", *dir, err)
	}
	defer func() { hold.Release() }()
	installer, err := serversetup.Open(*dir, version, img, serversetup.FindEngine(*project))
	if err != nil {
		return err
	}
	if err := installer.Settle(context.Background()); err != nil {
		log.Printf("A takeover or an update was cut in the middle and is not settled yet: %v", err) // the guide says what to do
	}
	guide, err := serversetup.NewGuide(installer)
	if err != nil {
		return err
	}
	if !*remote && !*noBrowser && !hasDesktop() {
		*remote = ask("This machine has no desktop. Open the guide from another computer of your network?")
		*noBrowser = true
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var next *exec.Cmd
	guide.Reopen = func(path string) error {
		if err := installer.Rest(); err != nil {
			return err
		}
		hold.Release()
		args := os.Args[1:]
		if *remote {
			args = append(slices.Clone(args), "-from-another-computer", "-no-browser") // answered already
		}
		c := exec.Command(path, args...)
		c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
		if err := c.Start(); err != nil {
			again, e := serversetup.Take(*dir)
			if e == nil {
				hold = again
				installer.Resume()
			}
			return errors.Join(err, e)
		}
		next = c
		// This page gets its answer first; the new program opens a page of its own.
		time.AfterFunc(time.Second, stop)
		return nil
	}
	srv := &http.Server{Handler: guide, ReadHeaderTimeout: 10 * time.Second, ErrorLog: log.New(quiet{}, "", 0)}
	address, listener, err := listen(*remote)
	if err != nil {
		return err
	}
	address += guide.Fragment()
	if err := hold.Tell(address); err != nil {
		log.Printf("Opened a second time, this program will not find its page: %v", err)
	}
	fmt.Printf("\nThe guide is open at\n\n  %s\n\nKeep this window open until you are done. Give the address to nobody.\n", address)
	if !*noBrowser {
		done, err := openBrowser(address)
		defer done()
		if err != nil {
			fmt.Println("The browser did not open by itself: copy the address into it.")
		}
	}
	go func() {
		<-ctx.Done()
		late, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = srv.Shutdown(late)
	}()
	if err := srv.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	if next != nil {
		// Whoever started this program waits for it: it ends with the new one.
		return next.Wait()
	}
	installer.Abandon()
	if installer.Status().Phase == "working" {
		fmt.Println("The installation was stopped halfway. Open the program again and it goes on from there.")
	}
	return nil
}

// showAgain is for somebody who closed the page of the guide and opens the program once more: the first one goes on, and
// its page comes back.
func showAgain(address string, remote, printed bool) error {
	switch {
	case address == "":
		return errors.New("this program is open already, in another window or for another person of this computer. If it no longer answers, end it or restart the computer")
	case remote && strings.HasPrefix(address, "http://127.0.0.1:"):
		return errors.New("this program is open already, for this computer only. Close it there first, then open it once more")
	case remote || printed || !hasDesktop():
		fmt.Printf("\nThe guide is open already, at\n\n  %s\n\nGive the address to nobody. If it does not answer, end that program or restart the computer.\n", address)
		return nil
	}
	done, err := openBrowser(address)
	if err != nil {
		done()
		return showAgain(address, false, true)
	}
	time.Sleep(10 * time.Second) // the browser reads the page that leads there
	done()
	return nil
}

// listen opens the guide's port: on this machine only, or for the network behind a certificate made for this run.
func listen(remote bool) (string, net.Listener, error) {
	if !remote {
		l, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return "", nil, err
		}
		return "http://" + l.Addr().String() + "/", l, nil
	}
	cert, err := oneTimeCert()
	if err != nil {
		return "", nil, err
	}
	l, err := net.Listen("tcp", ":7443")
	for tries := 0; err != nil && tries < 10; tries++ {
		time.Sleep(500 * time.Millisecond) // after an update the program before this one may still hold it
		l, err = net.Listen("tcp", ":7443")
	}
	if err != nil {
		return "", nil, fmt.Errorf("the guide cannot be opened to other computers: %w", err)
	}
	fmt.Printf("\nThe browser will warn about the certificate, because it was made just now. It is the right one if its\nSHA-256 fingerprint begins with %s\n", fingerprint(cert))
	host := serversetup.HomeAddress()
	if host == "" {
		host = "the-address-of-this-machine"
	}
	return "https://" + host + ":7443/", tls.NewListener(l, &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS13}), nil
}

func oneTimeCert() (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{SerialNumber: serial, NotBefore: now.Add(-24 * time.Hour), NotAfter: now.Add(7 * 24 * time.Hour), DNSNames: []string{"localhost"}}
	if ip := net.ParseIP(serversetup.HomeAddress()); ip != nil {
		tmpl.IPAddresses = []net.IP{ip}
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, err
}

func fingerprint(c tls.Certificate) string {
	sum := sha256.Sum256(c.Certificate[0])
	return strings.ReplaceAll(fmt.Sprintf("% X", sum[:8]), " ", ":")
}

// imagesOf reads the images the release build put in. A build without them takes the names of its version, which is
// for trying a build out: nothing vouches for what those names lead to.
func imagesOf(version, given string) (serversetup.Images, error) {
	var img serversetup.Images
	if given != "" {
		err := json.Unmarshal([]byte(given), &img)
		return img, err
	}
	name := func(what string) string { return "ghcr.io/mohamed-dn/" + what + ":" + strings.TrimPrefix(version, "v") }
	return serversetup.Images{
		Backend: name("neronet-backend"), Frontend: name("neronet-frontend"), Node: name("sovereign-node"),
		Backup: name("neronet-backup"), ACME: name("neronet-acme"),
	}, nil
}

// defaultDir is a folder that lasts and that other accounts do not read.
func defaultDir() string {
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		return "/var/lib/neronet-server"
	}
	base, err := os.UserConfigDir()
	if err != nil {
		base = "."
	}
	if runtime.GOOS == "windows" && os.Getenv("LocalAppData") != "" {
		base = os.Getenv("LocalAppData") // not copied to a company's server, as AppData is
	}
	return filepath.Join(base, "NeroNet", "server")
}

func hasDesktop() bool {
	return runtime.GOOS != "linux" || os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != ""
}

func ask(question string) bool {
	fmt.Printf("%s [y/N] ", question)
	line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes", "s", "si", "sì":
		return true
	}
	return false
}

// openBrowser opens the guide through a file that only this account can read. The address holds the key of the guide, and
// what a program is started with can be read by everybody on the machine. The function it returns removes the file.
func openBrowser(address string) (func(), error) {
	folder, page, err := doorway(address)
	if err != nil {
		return func() {}, err
	}
	command, args := "xdg-open", []string{page}
	switch runtime.GOOS {
	case "windows":
		command, args = "rundll32", []string{"url.dll,FileProtocolHandler", page}
	case "darwin":
		command = "open"
	}
	return func() { _ = os.RemoveAll(folder) }, exec.Command(command, args...).Start()
}

// doorway writes a page that leads to address, in a private folder of its own.
func doorway(address string) (folder, page string, err error) {
	where := ""
	if runtime.GOOS == "linux" {
		// A browser installed as a snap sees neither /tmp nor hidden folders.
		if home, err := os.UserHomeDir(); err == nil {
			where = home
		}
	}
	if folder, err = os.MkdirTemp(where, "neronet-guide-"); err != nil {
		return "", "", err
	}
	page = filepath.Join(folder, "guide.html")
	body := `<!doctype html><meta charset="utf-8"><title>NeroNet</title><meta http-equiv="refresh" content="0;url=` + html.EscapeString(address) + `">`
	if err := os.WriteFile(page, []byte(body), 0o600); err != nil {
		_ = os.RemoveAll(folder)
		return "", "", err
	}
	return folder, page, nil
}

// quiet drops what the HTTP server says about browsers that do not like the certificate.
type quiet struct{}

func (quiet) Write(p []byte) (int, error) { return len(p), nil }
