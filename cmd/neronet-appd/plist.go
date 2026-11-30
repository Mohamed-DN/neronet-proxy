package main

import (
	"bytes"
	"encoding/xml"
	"fmt"
)

// plistText is the launchd job of the service: run as root with the service's own group (the kill switch
// tells the service's sockets by it), start at boot, restart after a crash but not after a clean exit
// (`launchctl bootout` and SIGTERM end in a clean exit, so launchd does not bring it back).
func plistText(label string, args []string, group, logPath string) string {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	b.WriteString("<plist version=\"1.0\">\n<dict>\n")
	kv := func(key, value string) { fmt.Fprintf(&b, "\t<key>%s</key>\n\t%s\n", key, value) }
	kv("Label", xmlString(label))
	b.WriteString("\t<key>ProgramArguments</key>\n\t<array>\n")
	for _, a := range args {
		fmt.Fprintf(&b, "\t\t%s\n", xmlString(a))
	}
	b.WriteString("\t</array>\n")
	kv("UserName", xmlString("root"))
	kv("GroupName", xmlString(group))
	kv("RunAtLoad", "<true/>")
	kv("KeepAlive", "<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>")
	kv("ThrottleInterval", "<integer>10</integer>")
	kv("StandardOutPath", xmlString(logPath))
	kv("StandardErrorPath", xmlString(logPath))
	b.WriteString("</dict>\n</plist>\n")
	return b.String()
}

func xmlString(s string) string {
	var b bytes.Buffer
	b.WriteString("<string>")
	_ = xml.EscapeText(&b, []byte(s))
	b.WriteString("</string>")
	return b.String()
}
