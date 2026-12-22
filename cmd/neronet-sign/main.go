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
	"strings"
	"time"

	"golang.org/x/term"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

const usage = `neronet-sign: the owner's signatures

  neronet-sign keygen  -name NAME -out FILE
        Make a signing key, encrypted with a passphrase, and print its public half.
  neronet-sign public  -key FILE
        Print the public half of a key.
  neronet-sign release -key FILE -version vX.Y.Z -commit SHA -out neronet-release.json FILE...
        Sign the list of files of a release.
  neronet-sign members -key FILE -devices devices.json -out members.json
                       [-previous FILE] [-except ID,ID] [-yes]
        Sign the list of devices that belong to a network, after showing what
        changes since the last list you signed. devices.json is the console's
        answer. A copy of each signed list stays next to the key for the next
        time; -previous names another one.
  neronet-sign verify  -trust FILE -manifest neronet-release.json FILE...
        Check files against a signed release, trusting the public keys in FILE
        (default: the release keys built into this program).

The passphrase is asked on the terminal, or read from the first line of -passphrase-file.
`

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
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
	devices := fs.String("devices", "", "")
	previous := fs.String("previous", "", "")
	except := fs.String("except", "", "")
	yes := fs.Bool("yes", false, "")
	manifest := fs.String("manifest", release.ManifestName, "")
	if err := fs.Parse(args[1:]); err != nil {
		return err
	}
	switch args[0] {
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
		return printSigner(out, key.Signer(*name))
	case "public":
		_, signer, err := loadKey(*keyPath, *passFile)
		if err != nil {
			return err
		}
		return printSigner(out, signer)
	case "release":
		if *outPath == "" {
			return errors.New("release needs -out")
		}
		key, _, err := loadKey(*keyPath, *passFile)
		if err != nil {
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
		if *outPath == "" || *devices == "" {
			return errors.New("members needs -devices and -out")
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
		return nil, sigbundle.Signer{}, errors.New("name the key file with -key")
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

func printSigner(out io.Writer, s sigbundle.Signer) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "key id: %s\n", s.ID())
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
