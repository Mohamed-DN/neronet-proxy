package clientcore

import (
	"bufio"
	"fmt"
	"strconv"
	"strings"
)

// parseDefaultGateway reads /proc/net/route: the interface and the gateway (dotted quad) of the default route
// with the lowest metric, or "" when there is none.
func parseDefaultGateway(route string) (iface, gateway string) {
	best := -1
	sc := bufio.NewScanner(strings.NewReader(route))
	sc.Scan() // header
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 8 || f[1] != "00000000" || f[7] != "00000000" {
			continue
		}
		metric, err := strconv.Atoi(f[6])
		if err != nil || metric < 0 || (best >= 0 && metric >= best) {
			continue
		}
		ip, ok := hexIPv4(f[2])
		if !ok || ip == "0.0.0.0" {
			continue
		}
		best, iface, gateway = metric, f[0], ip
	}
	return iface, gateway
}

// hexIPv4 turns the little-endian hex of /proc/net/route into a dotted quad.
func hexIPv4(h string) (string, bool) {
	if len(h) != 8 {
		return "", false
	}
	v, err := strconv.ParseUint(h, 16, 32)
	if err != nil {
		return "", false
	}
	return fmt.Sprintf("%d.%d.%d.%d", byte(v), byte(v>>8), byte(v>>16), byte(v>>24)), true
}

// parseARPMAC finds the hardware address of an IPv4 neighbour in /proc/net/arp, "" when it is not there or
// not resolved.
func parseARPMAC(arp, ip string) string {
	sc := bufio.NewScanner(strings.NewReader(arp))
	sc.Scan()
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) >= 4 && f[0] == ip && f[3] != "00:00:00:00:00:00" {
			return strings.ToLower(f[3])
		}
	}
	return ""
}

// describeNetwork is the text that names a network: the gateway's hardware address (its address when the
// neighbour table does not have it) and the Wi-Fi name when there is one. "" with no default route.
func describeNetwork(route, arp, ssid string) string {
	_, gw := parseDefaultGateway(route)
	if gw == "" {
		return ""
	}
	id := "ip:" + gw
	if mac := parseARPMAC(arp, gw); mac != "" {
		id = "mac:" + mac
	}
	return id + "|ssid:" + strings.TrimSpace(ssid)
}
