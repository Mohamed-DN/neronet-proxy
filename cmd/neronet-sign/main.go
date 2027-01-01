// neronet-sign makes the owner's signing keys and signs with them. It runs on the owner's own
// computer and needs no network: a signing key never goes to CI, to the console or to a server.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/term"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

const usage = `neronet-sign: the owner's signatures

Opened with a double click, or started without anything, it shows a page in the browser of
this computer, for your key and the list of your devices. The list downloaded from the console
can also be dropped on the program. "neronet-sign menu" asks the same here, and publishes a
release; "neronet-sign devices.json" signs a downloaded list here.

  neronet-sign setup   [-test] [-copy FOLDER]
        Make your key, protect it with a passphrase and keep a second copy.
  neronet-sign publish -version vX.Y.Z [PACKAGE...]
        Check the files GitHub built, sign their list and publish the release.
        PACKAGE is a file built elsewhere that belongs to it. Needs gh, signed in.
  neronet-sign members -devices devices.json [-out FILE] [-previous FILE] [-except ID,ID] [-yes]
        Sign the list of devices that belong to a network, after showing what
        changes since the last list you signed.

For scripts and special cases:

  neronet-sign keygen  -name NAME -out FILE [-public FILE]
        Make a signing key at a place of your own, and print or write its public half.
  neronet-sign public  [-key FILE] [-public FILE]
        Print or write the public half of a key.
  neronet-sign release -version vX.Y.Z -commit SHA -out neronet-release.json FILE...
        Sign the list of files of a release, and publish nothing.
  neronet-sign verify  -trust FILE -manifest neronet-release.json FILE...
        Check files against a signed release, trusting the public keys in FILE
        (default: the release keys built into this program).
  neronet-sign trust   -public FILE -roots pkg/release/roots.json
        Add a public key to the ones programs are built with.
  neronet-sign roots   -version vX.Y.Z
        Check that the keys built into this program fit a release of that version.

-key names a key file; without it the key that setup made is used. The passphrase is asked
on the terminal, or read from the first line of -passphrase-file.
`

func main() {
	args := os.Args[1:]
	// Opened by a double click or by dropping files on it. There is no window to read: the page says everything.
	if alone() && (len(args) == 0 || (filepath.IsAbs(args[0]) && exists(args[0]))) {
		leaveWindow()
		if err := openPage(args...); err != nil {
			say(words().problem(err))
			os.Exit(1)
		}
		return
	}
	guided := term.IsTerminal(int(os.Stdin.Fd())) && (len(args) == 0 || (len(args) == 1 && (args[0] == "menu" || isDeviceExport(args[0]))))
	var err error
	if guided {
		in := bufio.NewReader(os.Stdin)
		if len(args) == 0 {
			if err = openPage(); err == nil {
				return
			}
			fmt.Println("The page cannot be opened:", err)
		}
		if len(args) == 0 || args[0] == "menu" {
			err = menu(os.Stdout, in)
		} else {
			err = signDownloaded(os.Stdout, args[0], in)
		}
		defer func() {
			fmt.Print("\nPress Enter to close. ")
			_, _ = in.ReadString('\n')
		}()
		if err != nil {
			fmt.Println("neronet-sign:", err)
		}
		return
	}
	if err = run(args, os.Stdout); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(2)
		}
		fmt.Fprintln(os.Stderr, "neronet-sign:", err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, usage)
		return flag.ErrHelp
	}
	fs := flag.NewFlagSet(args[0], flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(os.Stderr, usage) }
	name := fs.String("name", "", "")
	outPath := fs.String("out", "", "")
	keyPath := fs.String("key", "", "")
	passFile := fs.String("passphrase-file", "", "")
	version := fs.String("version", "", "")
	commit := fs.String("commit", "", "")
	trust := fs.String("trust", "", "")
	public := fs.String("public", "", "")
	roots := fs.String("roots", "pkg/release/roots.json", "")
	test := fs.Bool("test", false, "")
	copyTo := fs.String("copy", "", "")
	dir := fs.String("dir", "", "")
	repo := fs.String("repo", repository, "")
	devices := fs.String("devices", "", "")
	previous := fs.String("previous", "", "")
	except := fs.String("except", "", "")
	yes := fs.Bool("yes", false, "")
	manifest := fs.String("manifest", release.ManifestName, "")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	switch args[0] {
	case "setup":
		o := setupOptions{dir: *dir, test: *test, passFile: *passFile, copyTo: *copyTo, now: time.Now()}
		if term.IsTerminal(int(os.Stdin.Fd())) {
			o.in = bufio.NewReader(os.Stdin)
		}
		return setup(out, o)
	case "publish":
		key, signer, err := loadKey(*keyPath, *passFile)
		if err != nil {
			return err
		}
		return publish(out, key, signer, publishOptions{version: *version, repo: *repo, extra: fs.Args(), gh: runGH, in: bufio.NewReader(os.Stdin), now: time.Now()})
	case "trust":
		if *public == "" {
			return errors.New("trust needs -public")
		}
		return addRoot(*roots, *public)
	case "roots":
		trusted, err := release.TrustedSigners()
		if err != nil {
			return err
		}
		return release.CheckRoots(trusted, *version)
	case "keygen":
		if *name == "" || *outPath == "" {
			return errors.New("keygen needs -name and -out")
		}
		pass, err := passphrase(*passFile, true)
		if err != nil {
			return err
		}
		key, err := sigbundle.GenerateKey()
		if err != nil {
			return err
		}
		data, err := key.Encrypt(*name, pass)
		if err != nil {
			return err
		}
		if err := writeNew(*outPath, data, 0o600); err != nil {
			return err
		}
		return printSigner(out, key.Signer(*name), *public)
	case "public":
		_, signer, err := loadKey(*keyPath, *passFile)
		if err != nil {
			return err
		}
		return printSigner(out, signer, *public)
	case "release":
		if *outPath == "" {
			return errors.New("release needs -out")
		}
		key, signer, err := loadKey(*keyPath, *passFile)
		if err != nil {
			return err
		}
		if err := release.CheckKey(signer, *version); err != nil {
			return err
		}
		data, err := release.Sign(key, *version, *commit, time.Now(), fs.Args())
		if err != nil {
			return err
		}
		if err := writeNew(*outPath, data, 0o644); err != nil {
			return err
		}
		fmt.Fprintf(out, "signed %s with %d file(s): %s\n", *version, fs.NArg(), *outPath)
		return nil
	case "members":
		if *devices == "" {
			return errors.New("members needs -devices")
		}
		if *outPath == "" {
			*outPath = signedName(*devices, time.Now())
		}
		if *keyPath == "" {
			var err error
			if *keyPath, err = defaultKey(); err != nil {
				return err
			}
		}
		key, signer, err := loadKey(*keyPath, *passFile)
		if err != nil {
			return err
		}
		o := membersOptions{devices: *devices, previous: *previous, kept: *keyPath, out: *outPath, yes: *yes, answer: os.Stdin, now: time.Now()}
		if *except != "" {
			o.except = strings.Split(*except, ",")
		}
		return signMembers(out, key, signer, o)
	case "page":
		return openPage()
	case "verify":
		return verify(out, *trust, *manifest, fs.Args())
	}
	fs.Usage()
	return flag.ErrHelp
}

func verify(out io.Writer, trust, manifest string, files []string) error {
	trusted, err := release.TrustedSigners()
	if err != nil {
		return err
	}
	if trust != "" {
		data, err := os.ReadFile(trust)
		if err != nil {
			return err
		}
		var signer sigbundle.Signer
		if err := json.Unmarshal(data, &signer); err != nil {
			return fmt.Errorf("%s is not a public key: %w", trust, err)
		}
		trusted = []sigbundle.Signer{signer}
	}
	data, err := os.ReadFile(manifest)
	if err != nil {
		return err
	}
	m, err := release.Open(data, trusted)
	if err != nil {
		return err
	}
	if len(files) == 0 {
		return errors.New("name the files to check")
	}
	for _, f := range files {
		if err := m.CheckFile(f); err != nil {
			return err
		}
	}
	fmt.Fprintf(out, "%d file(s) belong to release %s, commit %s\n", len(files), m.Version, m.Commit)
	return nil
}

func loadKey(path, passFile string) (*sigbundle.PrivateKey, sigbundle.Signer, error) {
	if path == "" {
		var err error
		if path, err = defaultKey(); err != nil {
			return nil, sigbundle.Signer{}, err
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, sigbundle.Signer{}, err
	}
	pass, err := passphrase(passFile, false)
	if err != nil {
		return nil, sigbundle.Signer{}, err
	}
	return sigbundle.Decrypt(data, pass)
}

// printSigner writes the file itself when asked: "> file" in Windows PowerShell 5.1 writes UTF-16, which is not JSON.
func printSigner(out io.Writer, s sigbundle.Signer, path string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "key id: %s\n", s.ID())
	if path != "" {
		return writeNew(path, data, 0o644)
	}
	_, err = fmt.Fprintln(out, string(data))
	return err
}

// writeNew never replaces a file: the one at this path may be the only copy of a key.
func writeNew(path string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(data, '\n')); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func passphrase(file string, confirm bool) ([]byte, error) {
	if file != "" {
		f, err := os.Open(file)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		line, err := bufio.NewReader(f).ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, err
		}
		return bytes.TrimRight(line, "\r\n"), nil
	}
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return nil, errors.New("no terminal to ask the passphrase on: use -passphrase-file")
	}
	ask := func(prompt string) ([]byte, error) {
		fmt.Fprint(os.Stderr, prompt)
		defer fmt.Fprintln(os.Stderr)
		return term.ReadPassword(fd)
	}
	first, err := ask("Passphrase: ")
	if err != nil || !confirm {
		return first, err
	}
	second, err := ask("Passphrase again: ")
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(first, second) {
		return nil, errors.New("the two passphrases differ")
	}
	return first, nil
}
