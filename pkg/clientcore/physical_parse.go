package clientcore

import (
	"net"
	"strings"
)

// parseRouteInterface reads the interface name from the output of `route -n get default` ("interface: en0").
func parseRouteInterface(out string) string {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "interface:"); ok {
			return strings.TrimSpace(rest)
		}
	}
	return ""
}

// parseScutilDNS reads the nameserver addresses of the first resolver in the output of `scutil --dns`.
func parseScutilDNS(out string) []string {
	var servers []string
	seen := 0
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "resolver #") {
			seen++
			if seen > 1 {
				break
			}
			continue
		}
		if seen == 1 && strings.HasPrefix(line, "nameserver[") {
			if _, v, ok := strings.Cut(line, ":"); ok {
				if ip := net.ParseIP(strings.TrimSpace(v)); ip != nil && ip.To4() != nil {
					servers = append(servers, ip.String())
				}
			}
		}
	}
	return servers
}

// parseRouteGateway reads the gateway address from the output of `route -n get default` ("gateway: 192.0.2.1").
func parseRouteGateway(out string) string {
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if rest, ok := strings.CutPrefix(line, "gateway:"); ok {
			if ip := net.ParseIP(strings.TrimSpace(rest)); ip != nil {
				return ip.String()
			}
		}
	}
	return ""
}
