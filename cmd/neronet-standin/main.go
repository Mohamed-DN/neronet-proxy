// Command neronet-standin sleeps on a second machine and keeps a NeroNet network going while home is dark ("survival
// mode").
//
// It decides nothing. Once a minute it asks the judge, and only a grant that the judge signed lets it open the sealed box
// that home left here. Then it tells the devices what home had signed for them and where their peers are, names the devices
// that may use the relay, and with a wider grant shows a page on which people can block a device or a person. It adds
// nothing and lifts nothing; the devices check that themselves. Grants, keys and what they opened are in memory only, so
// a restart leaves it asleep until the judge speaks again.
package main

import (
	"context"
	"crypto/ed25519"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"syscall"
	"time"

	"golang.org/x/crypto/acme"

	"github.com/sovereign/proxy/v4/pkg/config"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

type settings struct {
	ListenAddr  string
	RelayAddr   string
	CertFile    string
	KeyFile     string
	StateDir    string
	JudgeURL    string
	JudgeKey    string
	HomeKey     string
	CAFile      string
	AcceptProxy bool
	// TLSName, instead of the two files, asks a public authority for the certificate (acme.go).
	TLSName       string
	AcceptTerms   bool
	ACMEDirectory string
	Every         time.Duration
	Logf          func(string, ...any)
}

const logName = "[NERONET-STANDIN] "

func main() {
	_ = config.LoadDotEnv()
	cfg := settings{Every: watchEvery, Logf: func(f string, v ...any) { log.Printf(logName+f, v...) }}
	flag.StringVar(&cfg.ListenAddr, "listen-addr", envOr("NERONET_STANDIN_LISTEN_ADDR", "0.0.0.0:8449"), "HTTPS listen address for home, devices and the page")
	flag.StringVar(&cfg.RelayAddr, "relay-listen-addr", envOr("NERONET_STANDIN_RELAY_LISTEN_ADDR", "127.0.0.1:8450"), "where the relay on this same computer asks for the devices, a loopback address; \"off\" for none")
	flag.StringVar(&cfg.CertFile, "tls-cert", os.Getenv("NERONET_STANDIN_TLS_CERT"), "TLS certificate (PEM), read again when it was renewed")
	flag.StringVar(&cfg.KeyFile, "tls-key", os.Getenv("NERONET_STANDIN_TLS_KEY"), "TLS private key (PEM)")
	flag.StringVar(&cfg.TLSName, "tls-name", os.Getenv("NERONET_STANDIN_TLS_NAME"), "instead of the files: the public name of this computer. The program asks a public authority for its certificate and renews it; the name stays in public lists for ever")
	flag.BoolVar(&cfg.AcceptTerms, "acme-accept-terms", os.Getenv("NERONET_STANDIN_ACME_ACCEPT_TERMS") == "true", "with -tls-name: you agree to the terms of that authority")
	flag.StringVar(&cfg.ACMEDirectory, "acme-directory", os.Getenv("NERONET_STANDIN_ACME_DIRECTORY"), "with -tls-name: address of the authority; Let's Encrypt when empty")
	flag.StringVar(&cfg.StateDir, "state-dir", envOr("NERONET_STANDIN_STATE_DIR", "/var/lib/neronet-standin"), "folder for the key, the sealed boxes and what was closed, for this program only")
	flag.StringVar(&cfg.JudgeURL, "judge-url", os.Getenv("NERONET_STANDIN_JUDGE_URL"), "address of the judge, https://name")
	flag.StringVar(&cfg.JudgeKey, "judge-key", os.Getenv("NERONET_STANDIN_JUDGE_KEY"), "public key of the judge (64 hex digits)")
	flag.StringVar(&cfg.HomeKey, "home-key", os.Getenv("NERONET_STANDIN_HOME_KEY"), "public key of home (64 hex digits)")
	flag.StringVar(&cfg.CAFile, "ca-file", os.Getenv("NERONET_STANDIN_CA_FILE"), "CA bundle for the judge; system roots when empty")
	flag.BoolVar(&cfg.AcceptProxy, "accept-proxy", os.Getenv("NERONET_STANDIN_ACCEPT_PROXY") == "true", "a router on this computer says first who is calling (PROXY protocol, version 1); only on a loopback listen address")
	initialise := flag.Bool("init", false, "make the key of this stand-in, print its public half and leave")
	check := flag.Bool("check", false, "say what is missing and leave; changes nothing")
	flag.Parse()
	noDumps()

	switch {
	case *initialise:
		if err := initKey(os.Stdout, cfg.StateDir); err != nil {
			log.Fatalf(logName+"%v", err)
		}
	case *check:
		if !checkAll(os.Stdout, cfg, time.Now()) {
			os.Exit(1)
		}
	default:
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		if err := run(ctx, cfg, nil); err != nil {
			log.Fatalf(logName+"%v", err)
		}
		log.Println(logName + "stopped")
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func initKey(out io.Writer, dir string) error {
	key, err := makeKey(dir)
	if err != nil {
		return err
	}
	public := key.Public().(ed25519.PublicKey)
	_, err = fmt.Fprintf(out, "Public key:  %s\nShort print: %s\n\nEnter the public key at home, in NeroNet, and compare the short print there with this one.\n",
		standin.PublicKey(key), shortPrint(public))
	return err
}

func (c settings) checkKeys(own string) error {
	switch {
	case !isKey(c.JudgeKey):
		return errors.New("the public key of the judge is missing or is no key (-judge-key)")
	case !isKey(c.HomeKey):
		return errors.New("the public key of home is missing or is no key (-home-key)")
	case c.JudgeKey == c.HomeKey || own == c.JudgeKey || own == c.HomeKey:
		return errors.New("judge, home and stand-in need a key each, and two of them are the same")
	}
	return nil
}

func isKey(s string) bool { return isHex(s, ed25519.PublicKeySize) }

func isLoopback(listen string) bool {
	ap, err := netip.ParseAddrPort(listen)
	return err == nil && ap.Addr().IsLoopback()
}

func (c settings) checkAddresses() error {
	if c.RelayAddr != "off" && !isLoopback(c.RelayAddr) {
		return errors.New("the relay asks on this computer only: -relay-listen-addr has to be 127.0.0.1 with a port, or \"off\"")
	}
	if c.AcceptProxy && !isLoopback(c.ListenAddr) {
		return errors.New("-accept-proxy believes what the caller says about itself: it needs a loopback -listen-addr")
	}
	return nil
}

// run serves until ctx ends. ready, when set, receives the bound addresses.
func run(ctx context.Context, cfg settings, ready func(public, relay net.Addr)) error {
	if cfg.Logf == nil {
		cfg.Logf = func(string, ...any) {}
	}
	// Little is alive here most of the time; a box that was opened should not leave its size behind.
	debug.SetGCPercent(50)
	key, err := loadKey(cfg.StateDir)
	if err != nil {
		return err
	}
	if err := errors.Join(cfg.checkKeys(standin.PublicKey(key)), cfg.checkAddresses(), cfg.checkTLS()); err != nil {
		return err
	}
	s, err := newServer(key, cfg.HomeKey, cfg.JudgeKey, newStore(cfg.StateDir), thisMoment, cfg.Logf)
	if err != nil {
		return err
	}
	w, err := newWatcher(s, cfg.JudgeURL, cfg.CAFile)
	if err != nil {
		return err
	}
	var cert interface {
		get(*tls.ClientHelloInfo) (*tls.Certificate, error)
		ends() time.Time
	}
	protocols := []string{"http/1.1"}
	fromFiles := &certificate{certFile: cfg.CertFile, keyFile: cfg.KeyFile, logf: cfg.Logf}
	asked, err := newIssued(cfg)
	if err != nil {
		return err
	}
	if cfg.TLSName != "" {
		cert, protocols = asked, append(protocols, acme.ALPNProto)
	} else if _, err := fromFiles.get(nil); err != nil {
		return fmt.Errorf("the TLS certificate: %w", err)
	} else {
		cert = fromFiles
	}
	s.certificateEnds = cert.ends

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return err
	}
	public := httpServer(newAPI(s).handler())
	public.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: cert.get, NextProtos: protocols}
	served := make(chan error, 2)
	go func() { served <- public.ServeTLS(limitListener(ln, cfg.AcceptProxy), "", "") }()
	defer func() { _ = public.Close() }()

	var relayAddr net.Addr
	if cfg.RelayAddr != "off" {
		relayLn, err := net.Listen("tcp", cfg.RelayAddr)
		if err != nil {
			return err
		}
		relayAddr = relayLn.Addr()
		relay := httpServer(s.relayHandler())
		go func() { served <- relay.Serve(limitListener(relayLn, false)) }()
		defer func() { _ = relay.Close() }()
	}

	watching, cancel := context.WithCancel(ctx)
	if cfg.TLSName != "" {
		go asked.keep(watching) // the authority asks on the port that is open now
	}
	done := make(chan struct{})
	go func() { defer close(done); w.run(watching, cfg.Every) }()
	defer func() { cancel(); <-done }()
	cfg.Logf("listening on %s; asleep until the judge gives a grant", ln.Addr())
	if ready != nil {
		ready(ln.Addr(), relayAddr)
	}
	select {
	case <-ctx.Done():
		shutdown, finished := context.WithTimeout(context.Background(), 5*time.Second)
		defer finished()
		_ = public.Shutdown(shutdown)
		return nil
	case err := <-served:
		return err
	}
}

func httpServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		TLSNextProto:      map[string]func(*http.Server, *tls.Conn, http.Handler){}, // HTTP/1.1 only
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       15 * time.Second,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          log.New(io.Discard, "", 0), // strangers' broken handshakes
	}
}

// checkAll says for each part whether it is there. It changes nothing and does not speak for this stand-in.
func checkAll(out io.Writer, cfg settings, now time.Time) bool {
	all := true
	say := func(what string, err error, fine string) {
		if err != nil {
			all = false
			_, _ = fmt.Fprintf(out, "MISSING  %s: %v\n", what, err)
			return
		}
		_, _ = fmt.Fprintf(out, "ok       %s: %s\n", what, fine)
	}
	own := ""
	key, err := loadKey(cfg.StateDir)
	if err == nil {
		own = standin.PublicKey(key)
		say("own key", nil, shortPrint(key.Public().(ed25519.PublicKey)))
	} else {
		say("own key", err, "")
	}
	say("keys of judge and home", cfg.checkKeys(own), "there")
	say("addresses", cfg.checkAddresses(), cfg.ListenAddr+", relay "+cfg.RelayAddr)

	fine, err := checkCertificate(cfg, now)
	say("TLS certificate", err, fine)
	say("folder", checkFolder(cfg.StateDir), cfg.StateDir)

	st := newStore(cfg.StateDir)
	m, err := st.load()
	say("what was closed", err, fmt.Sprintf("%d list(s)", len(m.Lists)))
	fine, err = checkBox(st, cfg.HomeKey, now)
	say("box from home", err, fine)
	fine, err = checkJudge(cfg)
	say("judge", err, fine)
	return all
}

func checkCertificate(cfg settings, now time.Time) (string, error) {
	if err := cfg.checkTLS(); err != nil {
		return "", err
	}
	certFile, keyFile := cfg.CertFile, cfg.KeyFile
	if cfg.TLSName != "" {
		certFile = acmeCache(acmeFolder(cfg.StateDir)).path(cfg.TLSName)
		keyFile = certFile
	}
	pair, _, err := readPair(certFile, keyFile)
	if cfg.TLSName != "" && errors.Is(err, fs.ErrNotExist) {
		return "", errors.New("there is none yet: the running program asks for it, its log says why it did not get one")
	}
	if err != nil {
		return "", err
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return "", err
	}
	day := leaf.NotAfter.UTC().Format("2006-01-02")
	left := leaf.NotAfter.Sub(now)
	switch {
	case cfg.TLSName != "" && leaf.VerifyHostname(cfg.TLSName) != nil:
		return "", errors.New("it is for another name")
	case now.After(leaf.NotAfter):
		return "", fmt.Errorf("it ended on %s", day)
	case now.Before(leaf.NotBefore):
		return "", errors.New("it is not valid yet, or the clock of this computer is wrong")
	case left < certificateLeft:
		return "", fmt.Errorf("it ends on %s and was not renewed", day)
	}
	return fmt.Sprintf("good until %s, %d days", day, int(left.Hours()/24)), nil
}

func checkFolder(dir string) error {
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("it is no folder")
	}
	if os.PathSeparator == '/' && info.Mode().Perm()&0o077 != 0 {
		return errors.New("others can look into it: chmod 700")
	}
	probe, err := os.CreateTemp(dir, ".check-*")
	if err != nil {
		return err
	}
	return errors.Join(probe.Close(), os.Remove(filepath.Join(dir, filepath.Base(probe.Name()))))
}

func checkBox(st *store, home string, now time.Time) (string, error) {
	numbers, err := st.boxes()
	if err != nil {
		return "", err
	}
	if len(numbers) == 0 {
		return "", errors.New("home has not sent one yet")
	}
	raw, err := st.readBox(numbers[0])
	if err != nil {
		return "", err
	}
	b, err := readBox(raw, home)
	if err != nil {
		return "", fmt.Errorf("number %d: %w", numbers[0], err)
	}
	age := now.Sub(time.Unix(b.MadeAt, 0)).Round(time.Minute)
	if age > time.Hour {
		return "", fmt.Errorf("number %d is %s old", b.Number, age)
	}
	return fmt.Sprintf("number %d, %s old", b.Number, age), nil
}

// checkJudge only opens a connection: a question of its own would get in the way of the program that runs.
func checkJudge(cfg settings) (string, error) {
	endpoint, err := judgeEndpoint(cfg.JudgeURL)
	if err != nil {
		return "", err
	}
	roots, err := judgeRoots(cfg.CAFile)
	if err != nil {
		return "", err
	}
	client := &http.Client{Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: roots}, Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Head(endpoint)
	if err != nil {
		return "", errors.New("it cannot be reached")
	}
	_ = resp.Body.Close()
	return "can be reached", nil
}
