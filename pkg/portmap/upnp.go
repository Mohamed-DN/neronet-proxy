package portmap

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/ipv4"

	"github.com/sovereign/proxy/v4/pkg/sockmark"
)

const (
	upnpAnswer = 256 << 10 // the longest description or answer that is read
	upnpName   = "udp"     // everybody in the network can read it
)

// These are variables for the tests.
var (
	ssdpPort uint16 = 1900
	upnpWait        = 2 * time.Second // for the answers to a search; twice that for a request
)

func hasCode(err error, codes ...int) bool {
	var refused *Refused
	return errors.As(err, &refused) && slices.Contains(codes, refused.Code)
}

// upnpRouter is the service of a router that opens ports.
type upnpRouter struct {
	link
	control *url.URL
	service string
	http    *http.Client
}

func openUPnP(ctx context.Context, l link, port, wanted uint16) (*Mapping, error) {
	r, err := findUPnP(ctx, l)
	if err != nil {
		return nil, err
	}
	got, err := r.call(ctx, "GetExternalIPAddress")
	if err != nil {
		return nil, err
	}
	outside, err := netip.ParseAddr(strings.TrimSpace(got["NewExternalIPAddress"]))
	if err != nil {
		return nil, errors.New("UPnP: the router does not know its outside address")
	}

	for range 4 {
		at := wanted
		m := &Mapping{External: netip.AddrPortFrom(outside, at), Lease: Lease, With: "UPnP", Release: func(ctx context.Context) error {
			return r.close(ctx, port, at)
		}}
		if err = r.open(ctx, port, m); err == nil {
			return m, nil
		}
		if !errors.Is(err, errTaken) {
			return nil, err
		}
		wanted = uint16(20000 + rand.IntN(40000))
	}
	return nil, err
}

var errTaken = errors.New("UPnP: the port is another computer's")

// entry is a port of the router: whether it leads to anything but this computer's port, and for how long it is open.
type entry struct {
	theirs  bool
	forever bool
}

// look asks the router about a port outside; nil without an error means that it is not open. A few routers do not know the
// question, which is an error too.
func (r *upnpRouter) look(ctx context.Context, port, outside uint16) (*entry, error) {
	got, err := r.call(ctx, "GetSpecificPortMappingEntry", "NewRemoteHost", "", "NewExternalPort", strconv.Itoa(int(outside)), "NewProtocol", "UDP")
	if hasCode(err, 714) { // NoSuchEntryInArray
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &entry{
		theirs:  strings.TrimSpace(got["NewInternalClient"]) != r.self.String() || strings.TrimSpace(got["NewInternalPort"]) != strconv.Itoa(int(port)),
		forever: strings.TrimSpace(got["NewLeaseDuration"]) == "0",
	}, nil
}

// close closes a port that is this computer's. The lease may have ended while it slept, and the port be another one's by now.
func (r *upnpRouter) close(ctx context.Context, port, outside uint16) error {
	if is, err := r.look(ctx, port, outside); err == nil && (is == nil || is.theirs) {
		return nil
	}
	_, err := r.call(ctx, "DeletePortMapping", "NewRemoteHost", "", "NewExternalPort", strconv.Itoa(int(outside)), "NewProtocol", "UDP")
	return err
}

func (r *upnpRouter) open(ctx context.Context, port uint16, m *Mapping) error {
	wanted := m.External.Port()
	outside := strconv.Itoa(int(wanted))
	// Some routers give the port of another computer to whoever asks last. Two nodes in one home would take it from each other.
	before, err := r.look(ctx, port, wanted)
	if err == nil && before != nil && before.theirs {
		return errTaken
	}
	// A router that only knows mappings without an end (code 725) opens none: the port would stay open after a computer
	// that is gone.
	_, err = r.call(ctx, "AddPortMapping",
		"NewRemoteHost", "", "NewExternalPort", outside, "NewProtocol", "UDP",
		"NewInternalPort", strconv.Itoa(int(port)), "NewInternalClient", r.self.String(), "NewEnabled", "1",
		"NewPortMappingDescription", upnpName, "NewLeaseDuration", strconv.Itoa(int(seconds(Lease))))
	if hasCode(err, 718, 729) { // ConflictInMappingEntry, ConflictWithOtherMechanisms
		return errTaken
	}
	if refused := (*Refused)(nil); errors.As(err, &refused) {
		return err
	}
	if err != nil && before != nil {
		return &Unclosed{m, err} // it was open before and is in use: the next try will tell
	}
	if err != nil {
		return m.giveBack(ctx, err) // the answer was lost, and the port may be open
	}
	// Some take the lease, say yes, and keep the port open without an end.
	if is, err := r.look(ctx, port, wanted); err == nil && is != nil && is.forever && !is.theirs {
		m.Lease = noEnd
		return m.giveBack(ctx, &Refused{With: "UPnP", Code: 725, what: "an end of the port"})
	}
	return nil
}

// findUPnP asks the router, and nobody else, where its description is, and reads it.
func findUPnP(ctx context.Context, l link) (*upnpRouter, error) {
	c, err := sockmark.ListenUDP("udp4", net.UDPAddrFromAddrPort(netip.AddrPortFrom(l.self, 0)))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	p := ipv4.NewPacketConn(c)
	if at := interfaceOf(l.self); at != nil {
		_ = p.SetMulticastInterface(at)
	}
	_ = p.SetMulticastTTL(2)
	group := netip.AddrFrom4([4]byte{239, 255, 255, 250})
	ask := func() {
		for _, kind := range []string{"urn:schemas-upnp-org:device:InternetGatewayDevice:1", "urn:schemas-upnp-org:device:InternetGatewayDevice:2"} {
			for _, to := range []netip.Addr{group, l.router} {
				_, _ = c.WriteToUDPAddrPort([]byte("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: "+kind+"\r\n\r\n"),
					netip.AddrPortFrom(to, ssdpPort))
			}
		}
	}
	client := l.httpClient()
	last, tried := error(ErrNoRouter), map[string]bool{}
	buf := make([]byte, 2048)
	for range 2 {
		ask()
		_ = c.SetReadDeadline(time.Now().Add(upnpWait / 2))
		for ctx.Err() == nil && len(tried) < 4 {
			n, from, err := c.ReadFromUDPAddrPort(buf)
			if err != nil {
				break
			}
			if from.Addr().Unmap() != l.router {
				continue
			}
			where, ok := header(string(buf[:n]), "location")
			if !ok || tried[where] {
				continue
			}
			tried[where] = true
			r, err := describe(ctx, client, l, where)
			if err == nil {
				return r, nil
			}
			last = err
		}
	}
	return nil, last
}

func header(answer, name string) (string, bool) {
	for line := range strings.SplitSeq(answer, "\n") {
		if key, value, ok := strings.Cut(line, ":"); ok && strings.EqualFold(strings.TrimSpace(key), name) {
			return strings.TrimSpace(value), true
		}
	}
	return "", false
}

func interfaceOf(self netip.Addr) *net.Interface {
	all, _ := net.Interfaces()
	for _, i := range all {
		addrs, _ := i.Addrs()
		if a, ok := address(addrs); ok && a == self {
			return &i
		}
	}
	return nil
}

// httpClient opens connections to the router only, whatever a description or a redirection says.
func (l link) httpClient() *http.Client {
	d := sockmark.Dialer()
	return &http.Client{
		Timeout:       upnpWait * 2,
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("the router sends elsewhere") },
		Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			at, err := netip.ParseAddrPort(addr)
			if err != nil || at.Addr() != l.router {
				return nil, fmt.Errorf("UPnP: %s is not the router", addr)
			}
			return d.DialContext(ctx, "tcp4", addr)
		}},
	}
}

type upnpDevice struct {
	Services []struct {
		Type    string `xml:"serviceType"`
		Control string `xml:"controlURL"`
	} `xml:"serviceList>service"`
	Devices []upnpDevice `xml:"deviceList>device"`
}

// find returns the first service that opens ports. depth ends a description that goes round and round.
func (d upnpDevice) find(depth int) (service, control string) {
	for _, s := range d.Services {
		switch t := strings.TrimSpace(s.Type); t {
		case "urn:schemas-upnp-org:service:WANIPConnection:1", "urn:schemas-upnp-org:service:WANIPConnection:2",
			"urn:schemas-upnp-org:service:WANPPPConnection:1":
			return t, strings.TrimSpace(s.Control)
		}
	}
	if depth > 0 {
		for _, inner := range d.Devices {
			if service, control = inner.find(depth - 1); service != "" {
				return service, control
			}
		}
	}
	return "", ""
}

func describe(ctx context.Context, client *http.Client, l link, where string) (*upnpRouter, error) {
	base, err := url.Parse(where)
	if err != nil || base.Scheme != "http" {
		return nil, fmt.Errorf("UPnP: %q is no address of a description", where)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base.String(), nil)
	if err != nil {
		return nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var root struct {
		Base   string     `xml:"URLBase"`
		Device upnpDevice `xml:"device"`
	}
	if err := decoder(io.LimitReader(res.Body, upnpAnswer)).Decode(&root); err != nil {
		return nil, fmt.Errorf("UPnP: the description cannot be read: %w", err)
	}
	service, control := root.Device.find(4)
	if service == "" {
		return nil, errors.New("UPnP: the router opens no ports")
	}
	if b, err := url.Parse(strings.TrimSpace(root.Base)); err == nil && b.Scheme == "http" {
		base = b
	}
	at, err := base.Parse(control)
	if err != nil || at.Scheme != "http" {
		return nil, fmt.Errorf("UPnP: %q is no address of a service", control)
	}
	return &upnpRouter{link: l, control: at, service: service, http: client}, nil
}

// call does one action. The arguments are names and values in turn.
func (r *upnpRouter) call(ctx context.Context, action string, args ...string) (map[string]string, error) {
	var b bytes.Buffer
	b.WriteString(`<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>`)
	fmt.Fprintf(&b, `<u:%s xmlns:u="%s">`, action, r.service)
	for i := 0; i+1 < len(args); i += 2 {
		fmt.Fprintf(&b, "<%s>", args[i])
		_ = xml.EscapeText(&b, []byte(args[i+1]))
		fmt.Fprintf(&b, "</%s>", args[i])
	}
	fmt.Fprintf(&b, "</u:%s></s:Body></s:Envelope>", action)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.control.String(), &b)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header["SOAPAction"] = []string{fmt.Sprintf(`"%s#%s"`, r.service, action)}
	res, err := r.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	values, err := leaves(io.LimitReader(res.Body, upnpAnswer))
	if code := values["errorCode"]; res.StatusCode != http.StatusOK || code != "" {
		n, _ := strconv.Atoi(strings.TrimSpace(code))
		return nil, &Refused{With: "UPnP", Code: n, what: action}
	}
	return values, err
}

// decoder reads XML also from routers that write in Latin-1. Only names of things are in it, so near enough is enough for
// the other sets of one byte for each letter.
func decoder(from io.Reader) *xml.Decoder {
	d := xml.NewDecoder(from)
	d.CharsetReader = func(set string, in io.Reader) (io.Reader, error) {
		switch strings.ToLower(set) {
		case "us-ascii", "iso-8859-1", "iso-8859-15", "windows-1252":
		default:
			return nil, fmt.Errorf("UPnP: unknown character set %q", set)
		}
		raw, err := io.ReadAll(in) // from has an end
		letters := make([]rune, len(raw))
		for i, b := range raw {
			letters[i] = rune(b)
		}
		return strings.NewReader(string(letters)), err
	}
	return d
}

// leaves reads the elements of an answer that hold only text, by name.
func leaves(from io.Reader) (map[string]string, error) {
	out := map[string]string{}
	d := decoder(from)
	text := ""
	for {
		token, err := d.Token()
		if errors.Is(err, io.EOF) {
			return out, nil
		}
		if err != nil {
			return out, fmt.Errorf("UPnP: the answer cannot be read: %w", err)
		}
		switch t := token.(type) {
		case xml.StartElement:
			text = ""
		case xml.CharData:
			text += string(t)
		case xml.EndElement:
			if _, seen := out[t.Name.Local]; !seen {
				out[t.Name.Local] = text
			}
			text = ""
		}
	}
}
