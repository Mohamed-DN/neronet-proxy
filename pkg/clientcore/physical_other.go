//go:build !windows && !darwin

package clientcore

import "errors"

// Linux routes by the packet mark and has no interface to find; nothing else has an exit.
func physicalInterface(string) (uint32, error) {
	return 0, errors.New("the real network interface is looked up on Windows and macOS only")
}

func physicalDNS(string) []string { return nil }

func scopedDefault() (string, string, error) {
	return "", "", errors.New("scoped routes are a macOS matter")
}
