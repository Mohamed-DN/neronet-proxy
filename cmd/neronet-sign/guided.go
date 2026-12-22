package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sovereign/proxy/v4/pkg/release"
	"github.com/sovereign/proxy/v4/pkg/sigbundle"
)

// The steps for a person who does not want to know about keys and options: everything has a place of its own, the
// program asks, and what it asks for can be typed or dropped on its window.

// keyNames are the files of the owner's key and of a key for trying things out.
func keyNames(test bool) (private, public string) {
	if test {
		return "test.key", "test-public.json"
	}
	return "owner.key", "owner-public.json"
}

// keyDir is outside any repository and private to the person's account.
func keyDir() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "NeroNet", "signing"), nil
}

// defaultKey is the owner's key, or the test key when there is no other.
func defaultKey() (string, error) {
	dir, err := keyDir()
	if err != nil {
		return "", err
	}
	for _, test := range []bool{false, true} {
		name, _ := keyNames(test)
		if path := filepath.Join(dir, name); exists(path) {
			return path, nil
		}
	}
	return "", errors.New("there is no signing key on this computer yet: run neronet-sign setup, or name one with -key")
}

func exists(path string) bool { _, err := os.Stat(path); return err == nil }

type setupOptions struct {
	dir      string
	test     bool
	passFile string
	copyTo   string // a folder for the second copy; asked for when empty
	in       *bufio.Reader
	now      time.Time
}

// setup makes the key, protects it with a passphrase, puts a second copy where the owner says and reads that copy back.
func setup(out io.Writer, o setupOptions) error {
	if o.dir == "" {
		var err error
		if o.dir, err = keyDir(); err != nil {
			return err
		}
	}
	private, public := keyNames(o.test)
	keyPath, publicPath := filepath.Join(o.dir, private), filepath.Join(o.dir, public)
	if exists(keyPath) {
		return fmt.Errorf("there is a key already, and it is not replaced: %s", keyPath)
	}
	if exists(publicPath) {
		return fmt.Errorf("the public half of an earlier key is here, without the key: look for its second copy, or move this file away first: %s", publicPath)
	}
	name := "owner-" + o.now.Format("2006")
	if o.test {
		name = release.TestPrefix + o.now.Format("2006-01-02")
		fmt.Fprintln(out, "This makes a TEST key. It signs test versions only, and no public release can carry it.")
	} else {
		fmt.Fprintln(out, "This makes the key that says a NeroNet release or a list of devices is really yours.")
	}
	fmt.Fprintln(out, "Choose a passphrase of at least 12 characters. Nobody can recover it: write it down and keep it safe.")
	pass, err := passphrase(o.passFile, true)
	if err != nil {
		return err
	}
	key, err := sigbundle.GenerateKey()
	if err != nil {
		return err
	}
	data, err := key.Encrypt(name, pass)
	if err != nil {
		return err
	}
	signer, err := json.MarshalIndent(key.Signer(name), "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(o.dir, 0o700); err != nil {
		return err
	}
	if err := writeNew(keyPath, data, 0o600); err != nil {
		return err
	}
	if err := writeNew(publicPath, signer, 0o644); err != nil {
		return err
	}
	fmt.Fprintf(out, "\nYour key:         %s\n                  Never send it to anyone and never put it on a server.\n"+
		"Its public half:  %s\n                  This one is not secret: programs use it to recognise your signature.\n"+
		"Key id:           %s\n", keyPath, publicPath, key.Signer(name).ID())

	if o.copyTo == "" && o.in != nil {
		fmt.Fprint(out, "\nA lost key cannot be recovered. Put in a USB stick and type or drop its folder here\nfor a second copy (Enter to do it later): ")
		line, _ := o.in.ReadString('\n')
		o.copyTo = typedPath(line)
	}
	if o.copyTo == "" {
		fmt.Fprintf(out, "\nREMEMBER: there is no second copy yet. Copy %s to a USB stick and keep it apart.\n", keyPath)
		return nil
	}
	second := filepath.Join(o.copyTo, private)
	if err := writeNew(second, data, 0o600); err != nil {
		return fmt.Errorf("the key is ready, but the second copy failed: %w", err)
	}
	back, err := os.ReadFile(second)
	if err == nil {
		_, _, err = sigbundle.Decrypt(back, pass)
	}
	if err != nil {
		return fmt.Errorf("the key is ready, but the second copy cannot be read back: %w", err)
	}
	fmt.Fprintf(out, "\nThe second copy is at %s and opens with your passphrase. Keep it apart from this computer.\n", second)
	return nil
}

// typedPath is a path as a person types it or a terminal pastes a dropped file: with quotes, and spaces around.
func typedPath(line string) string {
	return strings.Trim(strings.TrimSpace(line), `"'`)
}

// signedName is where the signed form of a downloaded device list goes: beside it, and never over another file.
func signedName(devices string, now time.Time) string {
	base := strings.TrimSuffix(devices, filepath.Ext(devices))
	name := base + "-signed.json"
	if exists(name) {
		name = base + "-signed-" + now.Format("20060102-150405") + ".json"
	}
	return name
}

// isDeviceExport is whether a file is the console's list of devices, as downloaded.
func isDeviceExport(path string) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	var export deviceExport
	return json.Unmarshal(bytes.TrimSpace(data), &export) == nil && export.OrganizationID != "" && export.Devices != nil
}

// menu is what a double click shows.
func menu(out io.Writer, in *bufio.Reader) error {
	fmt.Fprint(out, "NeroNet: the owner's signature\n\n  1  Create my key\n  2  Sign the list of devices I downloaded from the console\n  3  Check, sign and publish a release\n  4  Create a test key\n\nChoose a number: ")
	choice, _ := in.ReadString('\n')
	switch strings.TrimSpace(choice) {
	case "1", "4":
		return setup(out, setupOptions{test: strings.TrimSpace(choice) == "4", in: in, now: time.Now()})
	case "2":
		fmt.Fprint(out, "Type the name of the downloaded file, or drop it here: ")
		line, _ := in.ReadString('\n')
		return signDownloaded(out, typedPath(line), in)
	case "3":
		fmt.Fprint(out, "Version, for example v4.1.0: ")
		version, _ := in.ReadString('\n')
		key, signer, err := loadKey("", "")
		if err != nil {
			return err
		}
		return publish(out, key, signer, publishOptions{version: strings.TrimSpace(version), repo: repository, gh: runGH, in: in, now: time.Now()})
	}
	return errors.New("nothing was done")
}

func signDownloaded(out io.Writer, path string, in *bufio.Reader) error {
	if !isDeviceExport(path) {
		return fmt.Errorf("%s is not the list of devices the console gives", path)
	}
	keyPath, err := defaultKey()
	if err != nil {
		return err
	}
	key, signer, err := loadKey(keyPath, "")
	if err != nil {
		return err
	}
	now := time.Now()
	o := membersOptions{devices: path, kept: keyPath, out: signedName(path, now), answer: in, now: now}
	if err := signMembers(out, key, signer, o); err != nil {
		return err
	}
	fmt.Fprintln(out, "Now upload that file in the console, where you downloaded the list.")
	return nil
}
