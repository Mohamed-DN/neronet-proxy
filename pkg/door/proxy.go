package door

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/textproto"
	"net/url"
	"slices"
	"strings"
	"time"
)

// errKey is a program behind the door that shows another key than the one an administrator saw.
var errKey = errors.New("the program shows another key")

// errConsole is a page that says it is one from which NeroNet itself is run.
var errConsole = errors.New("this is the console of NeroNet")

// ownConsole is a header on every answer of the console (console/backend/server.js, console/frontend/nginx.conf.template). By name and
// address the console cannot always tell that a page is its own; here it says so itself.
const ownConsole = "X-Nero-Console"

// foreign are headers with which proxies tell a program who is calling. One that comes from outside is a lie, whatever it
// says, and a program that was behind a proxy before may believe it.
var (
	foreign = []string{
		"Forwarded", "Proxy", "Via", "True-Client-Ip", "X-Client-Ip", "X-Cluster-Client-Ip", "X-Real-Ip", "X-Rewrite-Url",
		"X-Url-Scheme", "X-Scheme", "Front-End-Https", "Client-Ip", "Alt-Used",
		"X-Host", "X-User", "X-Email", "Fastly-Client-Ip",
	}
	foreignStarts = []string{
		"X-Forwarded", "X-Original-", "Remote-", "X-Remote-", "X-Auth", "X-Webauth-", "X-Neronet-", "X-Client-Cert", "X-Ssl-",
		"Ssl-", "Cf-", "Tailscale-", "X-Tailscale-", "X-Token-", "X-Goog-Authenticated-", "X-Pomerium-", "X-Ms-Client-Principal", "X-Envoy-",
	}
)

func isForeign(name string) bool {
	name = textproto.CanonicalMIMEHeaderKey(name)
	// Programs behind CGI and its like read a hyphen and an underscore as one.
	return strings.Contains(name, "_") || slices.Contains(foreign, name) ||
		slices.ContainsFunc(foreignStarts, func(p string) bool { return strings.HasPrefix(name, p) })
}

// page serves one service.
type page struct {
	Service
	proxy *httputil.ReverseProxy
}

func newPage(s Service, d *Door) *page {
	target := &url.URL{Scheme: s.Target.Scheme, Host: s.Target.Address.String()}
	dial := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	if at := s.Target.Address.Addr().Unmap(); at.Is4() && at.IsLoopback() {
		// An address of the door's own, so that a program can tell its visitors from the machine itself.
		dial.LocalAddr = &net.TCPAddr{IP: d.loopback}
	}
	transport := &http.Transport{
		// Always the address of the service, whatever the request asks for. No Proxy: the environment has no say.
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dial.DialContext(ctx, "tcp", s.Target.Address.String())
		},
		TLSClientConfig: &tls.Config{
			MinVersion: tls.VersionTLS12,
			ServerName: s.Name,
			// The key is compared below, with the ones an administrator saw. No authority vouches for a program at home.
			InsecureSkipVerify: true, //nolint:gosec // see VerifyConnection
			VerifyConnection: func(c tls.ConnectionState) error {
				if len(c.PeerCertificates) == 0 || !slices.Contains(s.Target.Keys, KeyOf(c.PeerCertificates[0])) {
					return errKey
				}
				return nil
			},
		},
		TLSHandshakeTimeout: 10 * time.Second,
		ForceAttemptHTTP2:   true,
		MaxIdleConnsPerHost: 16,
		IdleConnTimeout:     90 * time.Second,
		// The browser and the program agree on this between them.
		DisableCompression: true,
	}
	p := &page{Service: s}
	p.proxy = &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0), // it would name the target; failed says what is worth saying
		Rewrite: func(r *httputil.ProxyRequest) {
			visit := visitOf(r.In.Context())
			for name := range r.Out.Header {
				if isForeign(name) {
					delete(r.Out.Header, name)
				}
			}
			if cookies := r.Out.Header["Cookie"]; len(cookies) > 0 {
				kept := make([]string, 0, len(cookies))
				for _, c := range cookies {
					if c = withoutLink(c); c != "" {
						kept = append(kept, c)
					}
				}
				r.Out.Header["Cookie"] = kept
			}
			r.Out.Trailer = nil
			r.Out.URL.Scheme, r.Out.URL.Host = target.Scheme, target.Host
			r.Out.URL.RawQuery = r.In.URL.RawQuery
			r.Out.Host = s.Name
			from := visit.From.String()
			if visit.Entrance {
				from = outsider
			}
			r.Out.Header["X-Forwarded-For"] = []string{from}
			r.Out.Header["X-Forwarded-Proto"] = []string{"https"}
			r.Out.Header["X-Forwarded-Host"] = []string{s.Name}
		},
		ModifyResponse: func(r *http.Response) error {
			if len(r.Header.Values(ownConsole)) > 0 && visitOf(r.Request.Context()).Entrance {
				return errConsole
			}
			return p.answered(r)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) { d.failed(w, r, p, err) },
	}
	return p
}

// answered makes what a program says fit the name it has here.
func (p *page) answered(r *http.Response) error {
	// It would send the browser past the door.
	r.Header.Del("Alt-Svc")
	// A browser clears the cookies of the whole domain with it, those of the neighbours too.
	r.Header.Del("Clear-Site-Data")
	if cookies := slices.DeleteFunc(r.Header["Set-Cookie"], isLinkCookie); len(cookies) > 0 {
		r.Header["Set-Cookie"] = cookies
		for i, c := range cookies {
			cookies[i] = withoutDomain(c)
		}
	} else {
		delete(r.Header, "Set-Cookie")
	}
	for _, name := range []string{"Location", "Content-Location"} {
		to, err := url.Parse(r.Header.Get(name))
		if err != nil || to.Host == "" || to.Scheme != "http" && to.Scheme != "https" {
			continue
		}
		// A program that thinks it is reached by its own address, or without https.
		if own, err := netip.ParseAddrPort(to.Host); err == nil && own == p.Target.Address || strings.EqualFold(to.Hostname(), p.Name) {
			to.Scheme, to.Host = "https", p.Name
			r.Header.Set(name, to.String())
		}
	}
	return nil
}

// withoutDomain keeps a cookie with the page that sets it: with a Domain it would reach every neighbour, the sign-in pages
// of the same domain among them.
func withoutDomain(cookie string) string {
	parts := strings.Split(cookie, ";")
	return strings.Join(slices.DeleteFunc(parts, func(part string) bool {
		name, _, _ := strings.Cut(part, "=")
		return strings.EqualFold(strings.TrimSpace(name), "domain")
	}), ";")
}

// sameOrigin is whether a request that can change something comes from a page of this very name, or from no page at all.
// A neighbour under the same domain is the same site to a browser, which sends the cookies along.
func (p *page) sameOrigin(r *http.Request) bool {
	if from := r.Header.Get("Sec-Fetch-Site"); from != "" {
		return from == "same-origin" || from == "none"
	}
	origin := r.Header.Get("Origin")
	return origin == "" || strings.EqualFold(origin, "https://"+p.Name)
}

func (p *page) serve(w http.ResponseWriter, r *http.Request) {
	upgrade := r.Header.Get("Upgrade")
	websocket := strings.EqualFold(upgrade, "websocket")
	safe := r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
	switch {
	case r.Method == http.MethodConnect || upgrade != "" && !websocket:
		say(w, r, http.StatusBadRequest, saysUnusable)
	case (!safe || websocket) && !p.OtherOrigins && !p.sameOrigin(r):
		say(w, r, http.StatusForbidden, saysNeighbour)
	default:
		p.proxy.ServeHTTP(w, r)
	}
}

// failed says that a program did not answer, without telling the visitor where it is.
func (d *Door) failed(w http.ResponseWriter, r *http.Request, p *page, err error) {
	if r.Context().Err() != nil {
		panic(http.ErrAbortHandler) // the visitor has gone
	}
	if errors.Is(err, errConsole) {
		d.logf("service %s: %v, which no link opens", p.ID, err)
		say(w, r, http.StatusForbidden, saysNoLink)
		return
	}
	if errors.Is(err, errKey) {
		d.logf("service %s: %v; it stays closed until an administrator accepts the new one", p.ID, err)
		if d.keyChanged != nil {
			d.keyChanged(p.ID)
		}
		say(w, r, http.StatusBadGateway, saysKey)
		return
	}
	d.logf("service %s: its program does not answer: %v", p.ID, plain(err))
	say(w, r, http.StatusBadGateway, saysSilent)
}

// plain is an error without what a request could have put into it.
func plain(err error) string {
	var op *net.OpError
	if errors.As(err, &op) {
		return op.Error()
	}
	return fmt.Sprintf("%T", err)
}
