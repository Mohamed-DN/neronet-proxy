package main

import (
	"encoding/xml"
	"io"
	"strings"
	"testing"
)

func TestPlistIsWellFormedAndRunsAsRootWithItsOwnGroup(t *testing.T) {
	text := plistText("com.neronet.app", []string{"/usr/local/libexec/neronet-app/neronet-appd", "run", "-control-url=https://console.example.test/a&b"}, "_neronetapp", "/var/log/neronet-app.log")
	d := xml.NewDecoder(strings.NewReader(text))
	d.Strict = true
	for {
		if _, err := d.Token(); err == io.EOF {
			break
		} else if err != nil {
			t.Fatalf("not well-formed XML: %v\n%s", err, text)
		}
	}
	for _, want := range []string{
		"<key>Label</key>\n\t<string>com.neronet.app</string>",
		"<key>UserName</key>\n\t<string>root</string>",
		"<key>GroupName</key>\n\t<string>_neronetapp</string>",
		"<key>RunAtLoad</key>\n\t<true/>",
		"<key>SuccessfulExit</key>",
		"-control-url=https://console.example.test/a&amp;b",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("the plist lacks %q:\n%s", want, text)
		}
	}
}
