// Package serversetup installs a NeroNet server for somebody who does not use a terminal (ADR 0054): it writes the
// server's files, starts it through the container engine of the machine, and shows a guide in the browser.
package serversetup

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"maps"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	proxy "github.com/sovereign/proxy/v4"
	"github.com/sovereign/proxy/v4/internal/durable"
)

// Reach is where the server can be used from.
type Reach string

const (
	// Anywhere needs a name on the Internet; the certificate comes from Let's Encrypt.
	Anywhere Reach = "anywhere"
	// Home answers on an address of the home network, with a certificate of its own.
	Home Reach = "home"
)

// Settings are the person's choices. The password is not one of them: it goes to the server and nowhere else.
type Settings struct {
	Reach   Reach  `json:"reach"`
	Address string `json:"address"` // the name for Anywhere, the machine's address for Home
	// Door is the program that opens the home's web pages over https, beside the gateway (ADR 0064). SetDoor changes it.
	Door bool `json:"door,omitempty"`
	// Waker is what wakes computers of the home for the gateway (ADR 0073). It comes and goes with the home network.
	Waker bool `json:"waker,omitempty"`
	// Strict opens the ways in for networks that block VPNs: AmneziaWG on a port of its own, and WireGuard inside the
	// https of the site. SetStrict changes it.
	Strict bool `json:"strict,omitempty"`
	// Signed makes the gateway obey the owner's signed list of devices (ADR 0047). SetSigned changes it.
	Signed bool `json:"signed,omitempty"`
	// Kept are the Compose files of a server that was taken over, besides the main one and those of Door and Waker, and
	// Secrets the certificates and keys that stayed where they were (ADR 0076).
	Kept    []string          `json:"kept,omitempty"`
	Secrets map[string]string `json:"secrets,omitempty"`
	// Volumes are those that another project of this server made and this one goes on using, by their name in the files.
	Volumes map[string]string `json:"volumes,omitempty"`
}

// Problem is something the person can put right. Code names it in the guide's own words.
type Problem struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

func (p *Problem) Error() string { return strings.TrimSpace(p.Code + " " + p.Detail) }

var nameRE = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$`)

// siteRE is a name or an address, with a port or without.
var siteRE = regexp.MustCompile(`^([a-z0-9]([a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])(:[0-9]{1,5})?$`)

// chosen is Clean for what a person chooses in the guide: a server of the kind Kept is found, not chosen.
func (s Settings) chosen() (Settings, error) {
	if s.Reach == Kept {
		return s, &Problem{Code: "bad_choice"}
	}
	s.Kept, s.Secrets = nil, nil
	return s.Clean()
}

// Clean checks the choices and returns them in the form they are used in. A pasted address of a page is understood.
func (s Settings) Clean() (Settings, error) {
	a := strings.ToLower(strings.TrimSpace(s.Address))
	a = strings.TrimPrefix(strings.TrimPrefix(a, "https://"), "http://")
	a, _, _ = strings.Cut(a, "/")
	a = strings.TrimSuffix(a, ".")
	s.Address = a
	switch s.Reach {
	case Anywhere:
		if len(a) > 253 || !nameRE.MatchString(a) {
			return s, &Problem{Code: "bad_name"}
		}
	case Home:
		ip, err := netip.ParseAddr(a)
		if err != nil || !ip.Is4() || ip.IsUnspecified() || ip.IsMulticast() {
			return s, &Problem{Code: "bad_address"}
		}
	case Kept:
		if !siteRE.MatchString(a) {
			return s, &Problem{Code: "bad_address"}
		}
		for _, name := range s.Kept {
			if !slices.Contains(keptFiles, name) && !ownRE.MatchString(name) {
				return s, &Problem{Code: "bad_choice"}
			}
		}
	default:
		return s, &Problem{Code: "bad_choice"}
	}
	return s, nil
}

// URL is where the site opens.
func (s Settings) URL() string {
	if s.Reach == Home {
		return "https://" + s.Address + ":8443"
	}
	return "https://" + s.Address
}

// Images are the container images of one version, by service.
type Images struct {
	Backend  string `json:"backend"`
	Frontend string `json:"frontend"`
	Node     string `json:"node"`
	Backup   string `json:"backup"`
	ACME     string `json:"acme"`
}

// Record is what is remembered about an installation between two runs of the program.
type Record struct {
	Settings
	Version string `json:"version"`
	Ready   bool   `json:"ready"`
	Old     *Old   `json:"old,omitempty"` // the server this one was made from, or is being made from
	// Project is the name of its containers in the engine, where an update gave them another than the first.
	Project string `json:"project,omitempty"`
	// Both says that an update has begun once, so that what goes by the second name is this server's own.
	Both     bool      `json:"both,omitempty"`
	Next     *Next     `json:"next,omitempty"`
	Leaving  *Leaving  `json:"leaving,omitempty"`
	WentBack *WentBack `json:"wentBack,omitempty"`
	// Copies is the project of an update that went back whose copies could not be deleted yet.
	Copies string `json:"copies,omitempty"`
	// Closed says that somebody has cut all devices off (CloseAccess).
	Closed bool `json:"closed,omitempty"`
}

const (
	recordFile = "server.json"
	envFile    = ".env"
	overlay    = "docker-compose.server.yml"
)

func loadRecord(dir string) (*Record, error) {
	b, err := os.ReadFile(filepath.Join(dir, recordFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var r Record
	if err := json.Unmarshal(b, &r); err != nil {
		return nil, fmt.Errorf("%s cannot be read: %w", recordFile, err)
	}
	if r.Settings, err = r.Clean(); err != nil {
		return nil, fmt.Errorf("%s cannot be read: %w", recordFile, err)
	}
	return &r, nil
}

func (r Record) save(dir string) error {
	b, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return durable.Write(filepath.Join(dir, recordFile), b, 0o600)
}

type secret struct {
	name  string
	bytes int
}

// ownNames are the settings that follow the person's choice: one of them that is not written any more is left out.
var ownNames = []string{"NERONET_PUBLIC_DOMAIN", "NERONET_CONSOLE_ORIGIN", "NERONET_ACME_AGREE_TOS", "NERONET_CONSOLE_PUBLIC_PORT", "NERONET_GATEWAY_BIND"}

// restartSetting is how the containers start again (docker-compose.yml).
const (
	restartSetting = "NERONET_RESTART"
	restartAlways  = "always"
)

// restarts adds how the containers start again to the settings that are written. When only the engine dies, Docker stops
// what went on running and counts it as stopped by hand, and "unless-stopped" then never starts it again. With Podman our
// unit starts the server, and "always" would have another unit of the system start the containers of both projects.
func (i *Installer) restarts(given map[string]string) map[string]string {
	all := maps.Clone(given)
	if all == nil {
		all = map[string]string{}
	}
	all[restartSetting] = restartAlways
	if i.podman {
		all[restartSetting] = "unless-stopped"
	}
	return all
}

// secrets are made once and never replaced: a new database password would not open the database there is.
var secrets = []secret{
	{"POSTGRES_PASSWORD", 24},
	{"SOVEREIGN_JWT_SECRET", 32},
	{"SOVEREIGN_REFRESH_SECRET", 32},
	{"SOVEREIGN_AUDIT_HMAC_SECRET", 32},
	{"SOVEREIGN_SHRED_KEK_SECRET", 32},
	// Only until the installer gives the first account the password the person chose.
	{"SOVEREIGN_ADMIN_PASS", 32},
	{"SOVEREIGN_REGISTRATION_TOKEN", 32},
	{"RESTIC_PASSWORD", 32},
	{"NERONET_WSS_PATH_PREFIX", 24},
}

func readEnv(dir string) (map[string]string, error) {
	b, err := os.ReadFile(filepath.Join(dir, envFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	return parseEnv(string(b)), nil
}

func parseEnv(text string) map[string]string {
	env := map[string]string{}
	for line := range strings.Lines(text) {
		if k, v, ok := strings.Cut(strings.TrimSpace(line), "="); ok && !strings.HasPrefix(k, "#") {
			env[k] = v
		}
	}
	return env
}

func writeEnv(dir string, s Settings, given map[string]string) error {
	have, err := readEnv(dir)
	if err != nil {
		return err
	}
	maps.Copy(have, given)
	var b, own strings.Builder
	b.WriteString("# Written by neronet-server. The secrets open your data and your backups: keep a copy elsewhere.\n")
	for _, secret := range secrets {
		v := have[secret.name]
		if v == "" {
			raw := make([]byte, secret.bytes)
			if _, err := rand.Read(raw); err != nil {
				return err
			}
			v = hex.EncodeToString(raw)
		}
		fmt.Fprintf(&b, "%s=%s\n", secret.name, v)
	}
	switch s.Reach {
	case Kept: // all of it is what the old server had
	case Anywhere:
		own.WriteString("SOVEREIGN_MFA_MANDATORY=admins\n")
		fmt.Fprintf(&own, "NERONET_PUBLIC_DOMAIN=%s\nNERONET_CONSOLE_ORIGIN=%s\n", s.Address, s.URL())
		// The guide asks for this before it installs anything.
		own.WriteString("NERONET_ACME_AGREE_TOS=true\nNERONET_CONSOLE_PUBLIC_PORT=443\n")
	default:
		fmt.Fprintf(&own, "SOVEREIGN_MFA_MANDATORY=admins\nNERONET_GATEWAY_BIND=%s\n", s.Address)
	}
	b.WriteString(own.String())
	// What somebody who knows the settings added stays.
	mine := parseEnv(own.String())
	for _, name := range slices.Sorted(maps.Keys(have)) {
		if _, ok := mine[name]; !ok && (s.Reach == Kept || !slices.Contains(ownNames, name)) && !slices.ContainsFunc(secrets, func(s secret) bool { return s.name == name }) {
			fmt.Fprintf(&b, "%s=%s\n", name, have[name])
		}
	}
	return durable.Write(filepath.Join(dir, envFile), []byte(b.String()), 0o600)
}

// composeFiles are the files of an installation, in the order they apply.
func composeFiles(s Settings) []string {
	files := []string{"docker-compose.yml"}
	if s.Reach == Anywhere {
		files = append(files, "docker-compose.acme.yml")
	}
	if s.Reach == Kept {
		files = append(files, s.Kept...)
	} else {
		files = append(files, "docker-compose.gateway.yml")
	}
	if s.Signed {
		files = append(files, "docker-compose.gateway-signed.yml")
	}
	if s.Strict {
		for _, name := range strictFiles {
			if !slices.Contains(files, name) {
				files = append(files, name)
			}
		}
	}
	if s.Door {
		files = append(files, "docker-compose.gateway-door.yml")
	}
	if s.Waker {
		files = append(files, "docker-compose.gateway-wake.yml")
	}
	return append(files, overlay)
}

const (
	wssFile = "docker-compose.wss.yml"
	awgFile = "docker-compose.gateway-awg.yml"
)

var strictFiles = []string{awgFile, wssFile}

// ownRoute says whether WireGuard inside https goes through the console. A server that was taken over with a proxy for it
// keeps that one.
func (s Settings) ownRoute() bool { return s.Strict && !slices.Contains(s.Kept, wssFile) }

// overlayFor is what an installation changes in the files the tests start: finished images in place of a build, the
// ports of a real server, and the address the server gives to devices.
func overlayFor(s Settings, img Images) string {
	var b strings.Builder
	b.WriteString("# Written by neronet-server at every start. Changes made here are lost.\nservices:\n")
	image := func(service, ref string) {
		fmt.Fprintf(&b, "  %s:\n    image: %q\n    build: !reset null\n    pull_policy: missing\n", service, ref)
	}
	route := func() {
		if s.ownRoute() {
			b.WriteString("    environment:\n      NERONET_WSS_ROUTE: \"on\"\n      NERONET_WSS_PATH_PREFIX: ${NERONET_WSS_PATH_PREFIX}\n")
		}
	}
	image("backend", img.Backend)
	if s.Reach == Kept {
		// The images only: every way in is as the person made it.
		image("frontend", img.Frontend)
		route()
		if slices.Contains(s.Kept, "docker-compose.acme.yml") {
			image("acme", img.ACME)
		}
		image("gateway", img.Node)
		besides(&b, s, img, image)
		b.WriteString("secrets:\n")
		for _, name := range slices.Sorted(maps.Keys(s.Secrets)) {
			fmt.Fprintf(&b, "  %s:\n    file: %q\n", name, strings.ReplaceAll(s.Secrets[name], "$", "$$"))
		}
		return b.String() + overlayVolumes(s)
	}
	fmt.Fprintf(&b, "    ports: !reset []\n    environment:\n      CORS_ORIGIN: %q\n      SOVEREIGN_CONTROL_PLANE_URL: %q\n",
		s.URL(), s.URL()+"/v4/control")
	image("frontend", img.Frontend)
	route()
	if s.Reach == Anywhere {
		b.WriteString("    ports: !override [\"80:80\", \"443:8443\"]\n")
		image("acme", img.ACME)
	} else {
		fmt.Fprintf(&b, "    ports: !override [\"%s:8443:8443\"]\n", s.Address)
	}
	image("gateway", img.Node)
	if s.Reach == Anywhere {
		// The public certificate names the public name, and the system's own roots vouch for it. The name leads to the
		// console inside the server's network too (docker-compose.acme.yml).
		fmt.Fprintf(&b, "    command: [\"-control-url\", \"https://%s:8443\"]\n    environment:\n      SOVEREIGN_CONTROL_PLANE_CA: \"\"\n", s.Address)
	} else {
		b.WriteString("    command: [\"-control-url\", \"https://frontend:8443\"]\n")
	}
	besides(&b, s, img, image)
	return b.String() + overlayVolumes(s)
}

// besides are the services that are the same for every server.
func besides(b *strings.Builder, s Settings, img Images, image func(service, ref string)) {
	if s.ownRoute() {
		// Through the console's own https: no port more, and none for this service on the machine.
		b.WriteString("  wstunnel:\n    ports: !reset []\n")
	}
	if s.Door {
		fmt.Fprintf(b, "  door:\n    image: %q\n    pull_policy: missing\n", img.Node)
	}
	if s.Waker {
		fmt.Fprintf(b, "  waker:\n    image: %q\n    pull_policy: missing\n", img.Node)
	}
	image("backup", img.Backup)
	image("backup-restore", img.Backup)
}

// writeFiles makes the folder of the server complete for these choices and images.
func writeFiles(dir string, s Settings, img Images, given map[string]string) error {
	if err := writeCompose(dir, s, img); err != nil {
		return err
	}
	if err := writeEnv(dir, s, given); err != nil || s.Reach == Kept {
		return err // its certificates are somebody else's
	}
	if err := os.MkdirAll(filepath.Join(dir, "certs"), 0o755); err != nil {
		return err
	}
	return writeCerts(filepath.Join(dir, "certs"), s, time.Now())
}

func writeCompose(dir string, s Settings, img Images) error {
	for _, name := range composeFiles(s) {
		if ownRE.MatchString(name) {
			continue // the person's own, which no release has
		}
		data := []byte(overlayFor(s, img))
		if name != overlay {
			var err error
			if data, err = proxy.ServerFiles.ReadFile(name); err != nil {
				return err
			}
		}
		if err := durable.Write(filepath.Join(dir, name), data, 0o600); err != nil {
			return err
		}
	}
	return nil
}

const (
	// Nothing renews the certificate of a server at home by itself; every update of the server does, from a year before
	// the end. 825 days is the longest that Apple's systems accept from a certificate authority of one's own.
	certLife  = 825 * 24 * time.Hour
	certRenew = 365 * 24 * time.Hour
	caLife    = 10 * 365 * 24 * time.Hour
)

// writeCerts keeps the certificate of a server at home: a CA of its own, made once, and a certificate for the
// address, made again when the address changes or the end comes near. A public server has them too, unused: Compose
// wants the files to be there.
func writeCerts(dir string, s Settings, now time.Time, names ...string) error {
	path := func(name string) string { return filepath.Join(dir, name) }
	ca, caKey, err := readPair(path("ca.crt"), path("ca.key"))
	if errors.Is(err, os.ErrNotExist) {
		ca, caKey, err = makeCA(path, now)
	}
	if err != nil {
		return fmt.Errorf("the server's certificate authority: %w", err)
	}
	ips := []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback}
	if s.Reach == Home {
		ips = append(ips, net.ParseIP(s.Address))
	}
	if old, _, err := readPair(path("server.crt"), path("server.key")); err == nil && now.Add(certRenew).Before(old.NotAfter) &&
		old.VerifyHostname(ips[len(ips)-1].String()) == nil && old.CheckSignatureFrom(ca) == nil {
		return nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	tmpl, err := certTemplate("NeroNet server", now, certLife)
	if err != nil {
		return err
	}
	tmpl.KeyUsage, tmpl.ExtKeyUsage = x509.KeyUsageDigitalSignature, []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}
	tmpl.DNSNames, tmpl.IPAddresses = append([]string{"frontend", "localhost"}, names...), ips
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, &key.PublicKey, caKey)
	if err != nil {
		return err
	}
	return writePair(path("server.crt"), path("server.key"), der, key)
}

func certTemplate(name string, now time.Time, life time.Duration) (*x509.Certificate, error) {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		return nil, err
	}
	return &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: name}, BasicConstraintsValid: true,
		// A clock a little behind the server's is common in a home.
		NotBefore: now.Add(-24 * time.Hour), NotAfter: now.Add(life - 24*time.Hour),
	}, nil
}

func makeCA(path func(string) string, now time.Time) (*x509.Certificate, *ecdsa.PrivateKey, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	host, _ := os.Hostname()
	tmpl, err := certTemplate(strings.TrimSpace("NeroNet of "+host), now, caLife)
	if err != nil {
		return nil, nil, err
	}
	tmpl.IsCA, tmpl.MaxPathLenZero, tmpl.KeyUsage = true, true, x509.KeyUsageCertSign|x509.KeyUsageCRLSign
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	if err := writePair(path("ca.crt"), path("ca.key"), der, key); err != nil {
		return nil, nil, err
	}
	cert, err := x509.ParseCertificate(der)
	return cert, key, err
}

func writePair(certPath, keyPath string, der []byte, key *ecdsa.PrivateKey) error {
	k, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	if err := durable.Write(keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k}), 0o600); err != nil {
		return err
	}
	return durable.Write(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
}

func readPair(certPath, keyPath string) (*x509.Certificate, *ecdsa.PrivateKey, error) {
	c, err := os.ReadFile(certPath)
	if err != nil {
		return nil, nil, err
	}
	k, err := os.ReadFile(keyPath)
	if err != nil {
		return nil, nil, err
	}
	cb, _ := pem.Decode(c)
	kb, _ := pem.Decode(k)
	if cb == nil || kb == nil {
		return nil, nil, errors.New("not a PEM file")
	}
	cert, err := x509.ParseCertificate(cb.Bytes)
	if err != nil {
		return nil, nil, err
	}
	key, err := x509.ParsePKCS8PrivateKey(kb.Bytes)
	if err != nil {
		return nil, nil, err
	}
	ec, ok := key.(*ecdsa.PrivateKey)
	if !ok || !ec.PublicKey.Equal(cert.PublicKey) {
		return nil, nil, errors.New("the key is not the certificate's")
	}
	return cert, ec, nil
}
