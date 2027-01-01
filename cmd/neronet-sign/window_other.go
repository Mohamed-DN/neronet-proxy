//go:build !windows

package main

import (
	"fmt"
	"os"
	"strings"

	"golang.org/x/term"
)

// alone is whether a desktop opened the program, with no terminal. macOS opens one by itself.
func alone() bool {
	return !term.IsTerminal(int(os.Stdin.Fd())) && (os.Getenv("DISPLAY") != "" || os.Getenv("WAYLAND_DISPLAY") != "")
}

func leaveWindow() {}

// ownersOnly makes the folder of the key, readable for nobody else.
func ownersOnly(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

func words() windowWords {
	for _, name := range []string{"LC_ALL", "LC_MESSAGES", "LANG"} {
		if language := os.Getenv(name); language != "" {
			if strings.HasPrefix(language, "it") {
				return italian
			}
			break
		}
	}
	return english
}

func say(text string) { _, _ = fmt.Fprintln(os.Stderr, text) }
