package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

var (
	ErrDNSLookupFailed = errors.New("DoH DNS query failed on all upstream resolvers")
)

// DNS answer codes (RFC 1035, section 4.1.1).
const (
	dnsNoError    = 0
	dnsNoSuchName = 3
)

type dohResponse struct {
	Status int `json:"Status"`
	Answer []struct {
		Name string `json:"name"`
		Type int    `json:"type"`
		TTL  int    `json:"TTL"`
		Data string `json:"data"`
	} `json:"Answer"`
}

type dnsCacheEntry struct {
	ips       []net.IP
	expiresAt time.Time
}

// DoHResolver resolves hostnames using encrypted DNS-over-HTTPS
type DoHResolver struct {
	mu         sync.RWMutex
	upstreams  []string
	httpClient *http.Client
	cache      map[string]*dnsCacheEntry
	system     func(ctx context.Context, network, host string) ([]net.IP, error)
	warnOnce   sync.Once
}

// NewDoHResolver creates a new DoH resolver with Cloudflare and Quad9 default endpoints
func NewDoHResolver(upstreams []string) *DoHResolver {
	if len(upstreams) == 0 {
		upstreams = []string{
			"https://1.1.1.1/dns-query",
			"https://dns.quad9.net/dns-query",
		}
	}

	return &DoHResolver{
		upstreams: upstreams,
		system:    net.DefaultResolver.LookupIP,
		cache:     make(map[string]*dnsCacheEntry),
		httpClient: &http.Client{
			Timeout: 5 * time.Second,
		},
	}
}

// ResolveIPs queries the DoH upstreams for IPv4/IPv6 addresses of a domain name
func (r *DoHResolver) ResolveIPs(ctx context.Context, domain string) ([]net.IP, error) {
	// If already an IP address, return directly
	if ip := net.ParseIP(domain); ip != nil {
		return []net.IP{ip}, nil
	}

	// Check cache
	r.mu.RLock()
	cached, ok := r.cache[domain]
	if ok && time.Now().Before(cached.expiresAt) {
		ips := cached.ips
		r.mu.RUnlock()
		return ips, nil
	}
	r.mu.RUnlock()

	if localName(domain) {
		return r.resolveSystem(ctx, domain, nil)
	}

	var lastErr error
	for _, upstream := range r.upstreams {
		reqURL := fmt.Sprintf("%s?name=%s&type=A", upstream, url.QueryEscape(domain))
		req, err := http.NewRequestWithContext(ctx, "GET", reqURL, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("Accept", "application/dns-json")

		resp, err := r.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}

		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			lastErr = fmt.Errorf("upstream returned status %d", resp.StatusCode)
			continue
		}

		var dohResp dohResponse
		err = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&dohResp)
		resp.Body.Close()
		if err != nil {
			lastErr = err
			continue
		}

		var ips []net.IP
		ttl := 300
		for _, ans := range dohResp.Answer {
			if ans.Type == 1 { // Type A (IPv4)
				if ip := net.ParseIP(ans.Data); ip != nil {
					ips = append(ips, ip)
					if ans.TTL > 0 && ans.TTL < ttl {
						ttl = ans.TTL
					}
				}
			}
		}

		if len(ips) > 0 {
			r.remember(domain, ips, time.Duration(ttl)*time.Second)
			return ips, nil
		}
		if dohResp.Status == dnsNoError || dohResp.Status == dnsNoSuchName {
			// A complete answer. Asking again in the clear would only show the name to the network.
			return nil, fmt.Errorf("%w: no address for this name", ErrDNSLookupFailed)
		}
		lastErr = fmt.Errorf("upstream answered with DNS status %d", dohResp.Status)
	}

	// Some networks block encrypted DNS. The name is then asked in the clear, unless the operator said never to.
	if encryptedOnly(os.Getenv("SOVEREIGN_REQUIRE_DOH")) {
		return nil, fmt.Errorf("%w: %v", ErrDNSLookupFailed, lastErr)
	}
	r.warnOnce.Do(func() {
		log.Printf("[Bridge] encrypted DNS does not answer (%v): names are looked up with the system resolver", lastErr)
	})
	return r.resolveSystem(ctx, domain, lastErr)
}

// maxCachedNames bounds the names kept: a proxy that runs for months sees a great many.
const maxCachedNames = 4096

func (r *DoHResolver) remember(domain string, ips []net.IP, ttl time.Duration) {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.cache) >= maxCachedNames {
		for name, entry := range r.cache {
			if !now.Before(entry.expiresAt) {
				delete(r.cache, name)
			}
		}
		if len(r.cache) >= maxCachedNames {
			clear(r.cache)
		}
	}
	r.cache[domain] = &dnsCacheEntry{ips: ips, expiresAt: now.Add(ttl)}
}

// encryptedOnly reads SOVEREIGN_REQUIRE_DOH. Whoever wrote anything but a clear no wanted it on.
func encryptedOnly(setting string) bool {
	switch strings.ToLower(strings.TrimSpace(setting)) {
	case "", "0", "f", "false", "n", "no", "off":
		return false
	}
	return true
}

// localName reports a name only the local network can know; a public resolver must not even be told it.
func localName(domain string) bool {
	name := strings.ToLower(strings.TrimSuffix(domain, "."))
	if !strings.Contains(name, ".") {
		return true
	}
	for _, suffix := range []string{".local", ".localhost", ".lan", ".internal", ".home.arpa"} {
		if strings.HasSuffix(name, suffix) {
			return true
		}
	}
	return false
}

func (r *DoHResolver) resolveSystem(ctx context.Context, domain string, lastErr error) ([]net.IP, error) {
	addrs, err := r.system(ctx, "ip4", domain)
	if err == nil && len(addrs) > 0 {
		return addrs, nil
	}

	if lastErr != nil {
		return nil, fmt.Errorf("%w: %v", ErrDNSLookupFailed, lastErr)
	}
	return nil, ErrDNSLookupFailed
}
