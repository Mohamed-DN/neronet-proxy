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

	img, err := imagesOf(version, images)
	if err != nil {
		return err
	}
	installer, err := serversetup.Open(*dir, version, img, serversetup.FindEngine(*project))
	if err != nil {
		return err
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
		args := os.Args[1:]
		if *remote {
			args = append(slices.Clone(args), "-from-another-computer", "-no-browser") // answered already
		}
		c := exec.Command(path, args...)
		c.Stdin, c.Stdout, c.Stderr = os.Stdin, os.Stdout, os.Stderr
		if err := c.Start(); err != nil {
			return err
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
	fmt.Printf("\nThe guide is open at\n\n  %s\n\nKeep this window open until you are done. Give the address to nobody.\n", address)
	if !*noBrowser {
		if err := openBrowser(address); err != nil {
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
	if installer.Status().Phase == "working" {
		fmt.Println("The installation was stopped halfway. Open the program again and it goes on from there.")
	}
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

func openBrowser(address string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", address).Start()
	case "darwin":
		return exec.Command("open", address).Start()
	default:
		return exec.Command("xdg-open", address).Start()
	}
}

// quiet drops what the HTTP server says about browsers that do not like the certificate.
type quiet struct{}

func (quiet) Write(p []byte) (int, error) { return len(p), nil }
