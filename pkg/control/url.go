package control

import (
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"strings"
)

// ErrInsecureURL is returned for a control plane address that would send the node's
// enrolment secret and credential over a network in clear.
var ErrInsecureURL = errors.New("the control plane address must be https unless it is this machine")

// CheckURL accepts an https address, or an http one whose host is this machine.
//
// "This machine" is the literal name localhost or a loopback address. Another name that
// happens to resolve to a loopback address is refused: what a name resolves to can change
// between this check and the request.
func CheckURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.Hostname() == "" {
		// The value is not repeated: it may hold a password.
		return errors.New("the control plane address is not a usable URL")
	}
	if u.User != nil {
		return errors.New("the control plane address must not carry a user name or password")
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return nil
	case "http":
		if isThisMachine(u.Hostname()) {
			return nil
		}
		return fmt.Errorf("%w: %s", ErrInsecureURL, u.Host)
	}
	return fmt.Errorf("%w: scheme %q", ErrInsecureURL, u.Scheme)
}

func isThisMachine(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	addr, err := netip.ParseAddr(host)
	return err == nil && addr.Unmap().IsLoopback()
}

// AllowInsecureURL lets this client use plain http to another machine. It exists for a
// laboratory whose network is the test itself; anyone on the path can then read the
// node's credential and answer in the control plane's name.
func (c *Client) AllowInsecureURL() {
	c.insecure = true
	if errors.Is(c.urlErr, ErrInsecureURL) {
		c.urlErr = nil
	}
}
