package control

import (
	"bytes"
	"cmp"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/sovereign/proxy/v4/pkg/sockmark"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/curve25519"
	"golang.org/x/crypto/hkdf"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/posture"
	"github.com/sovereign/proxy/v4/pkg/routes"
)

// ClientVersion is reported to the control plane on registration.
const ClientVersion = "v4.0.0"

// maxAnswerBytes is far above the largest network map; past it an answer is cut and does not parse.
const maxAnswerBytes = 64 << 20

// ErrNodeUnknown is returned when the control plane has no record of this node.
// It is recoverable: the node still holds its identity and can enrol again.
var ErrNodeUnknown = errors.New("control plane has no record of this node")

// ErrUnauthorized is returned when the control plane requires renewed registration:
// it expired, was revoked, or belongs to a registration the control plane no longer
// has. Also recoverable by enrolling again, which proves possession of the key.
// A restored database can also invalidate the server-issued observation session.
var ErrUnauthorized = errors.New("control plane requires renewed node registration")

// ErrExcluded is the control plane saying that this node is not in the mesh now: blocked, removed, or waiting for an
// administrator. Every other device has been told to drop it, and it drops them. Only an answer with one of these codes
// counts: a bare 403 can come from something in between.
var ErrExcluded = errors.New("the control plane has put this node out of the mesh")

var excludedCodes = map[string]bool{
	"node_excluded":      true,
	"awaiting_approval":  true,
	"device_key_expired": true,
	"device_rejected":    true,
}

// excludedError keeps the refusal's text, which callers read for its status, and is ErrExcluded.
type excludedError struct{ error }

func (e *excludedError) Is(target error) bool { return target == ErrExcluded }

// Client interacts with the SovereignMesh Control Plane Service
type Client struct {
	serverURL  string
	httpClient *http.Client
	// standInClient is for AskStandIn alone, whose server may have a certificate that this client does not accept for the
	// control plane and the relays (askStandInWith). nil: httpClient.
	standInClient *http.Client
	conns         openConns

	// urlErr is why serverURL may not be used, nil when it may. Every request returns
	// it before anything is sent (url.go).
	urlErr error
	// insecure is AllowInsecureURL.
	insecure bool

	// enrolToken is the fleet-wide enrolment token. It authorises enrolling a key
	// and listing exit bridges; it does not identify a node, and the control plane
	// refuses it on the per-node endpoints.
	enrolToken string

	// tokenMu guards both tokens: the heartbeat replaces authToken while the waits for a
	// change and for a probe send it.
	tokenMu sync.RWMutex

	// authToken is this node's own credential, issued by registration and rotated
	// by heartbeats. It is what the per-node endpoints accept.
	authToken string

	// The heartbeat loop and any caller that issues requests concurrently both
	// touch this, so it is guarded. Heartbeats are sent from one goroutine today,
	// which is exactly the kind of assumption that stops being true quietly.
	rttMu   sync.RWMutex
	lastRTT time.Duration

	// netmapStatus is what the control plane last answered a netmap request with, 0 for no answer.
	netmapStatus atomic.Int32
	// storageRefused is why it last refused the alerts of a storage server, so that the log says it once.
	storageRefused atomic.Pointer[string]
	pagesRefused   atomic.Pointer[string]
	filterRefused  atomic.Pointer[string]
	splitRefused   atomic.Pointer[string]
	routerRefused  atomic.Pointer[string]
	requestRefused atomic.Pointer[string]
	watchRefused   atomic.Pointer[string]
	linksRefused   atomic.Pointer[string]
	wakesRefused   atomic.Pointer[string]
	// unknown is until when to leave out a field that the control plane does not know (heartbeatExtra.field).
	unknown sync.Map
	// answers counts what the control plane itself answered (Answers).
	answers atomic.Uint64

	telemetryMu      sync.Mutex
	telemetrySession string
	telemetrySeq     uint64
	telemetrySource  func() (*NativeTelemetry, error)
}

// SetTelemetrySource installs the native measurement provider. A control plane
// without a telemetry_session in registration receives the unchanged old wire body.
func (c *Client) SetTelemetrySource(source func() (*NativeTelemetry, error)) {
	c.telemetryMu.Lock()
	defer c.telemetryMu.Unlock()
	c.telemetrySource = source
}

func (c *Client) nativeTelemetry() (*NativeTelemetry, error) {
	c.telemetryMu.Lock()
	defer c.telemetryMu.Unlock()
	if c.telemetrySession == "" || c.telemetrySource == nil {
		return nil, nil
	}
	snapshot, err := c.telemetrySource()
	if err != nil || snapshot == nil {
		return nil, err
	}
	if c.telemetrySeq == ^uint64(0) {
		return nil, errors.New("native telemetry sequence exhausted")
	}
	c.telemetrySeq++
	copy := *snapshot
	copy.SessionID = c.telemetrySession
	copy.Sequence = fmt.Sprint(c.telemetrySeq)
	return &copy, nil
}

func (c *Client) recordRTT(d time.Duration) {
	c.rttMu.Lock()
	c.lastRTT = d
	c.rttMu.Unlock()
}

// lastRTTMillis returns the previous round trip in whole milliseconds, rounded up
// so a sub-millisecond local round trip reports 1 rather than 0, which is the
// value reserved for "not measured yet".
func (c *Client) lastRTTMillis() uint32 {
	c.rttMu.RLock()
	d := c.lastRTT
	c.rttMu.RUnlock()

	if d <= 0 {
		return 0
	}

	ms := (d + time.Millisecond - 1) / time.Millisecond
	if ms > 60000 {
		return 60000
	}
	return uint32(ms)
}

// NewClient creates a new control plane API client
func NewClient(serverURL string) *Client {
	transport := markedTransport(http.DefaultTransport.(*http.Transport).Clone())
	c := &Client{
		serverURL: serverURL,
		urlErr:    CheckURL(serverURL),
		httpClient: &http.Client{
			Timeout:   10 * time.Second,
			Transport: transport,
			// No redirect is followed. net/http keeps the Authorization header for the
			// same host name, so a redirect from https to http would send it in clear.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
	c.conns.track(transport)
	return c
}

// answerHeader is on every answer that the control plane gives itself. Something else can answer in its place while it is off:
// a proxy or a tunnel in front of it, with any status and a page of its own.
const answerHeader = "X-Nero-Control"

// Answers counts the answers and refusals of the control plane itself. One that it could not work out, because its database is
// gone for example, does not count.
func (c *Client) Answers() uint64 { return c.answers.Load() }

func (c *Client) do(client *http.Client, req *http.Request) (*http.Response, error) {
	resp, err := client.Do(req)
	if err == nil && resp.StatusCode < 500 && resp.Header.Get(answerHeader) != "" {
		c.answers.Add(1)
	}
	return resp, err
}

// TransportTLSConfig reuses the installation CA for its sovereign relays. The
// returned clone contains trust configuration only, never the node credential.
func (c *Client) TransportTLSConfig() *tls.Config {
	if t, ok := c.httpClient.Transport.(*http.Transport); ok && t.TLSClientConfig != nil {
		cfg := t.TLSClientConfig.Clone()
		// The trust (pinned CA, server name rules) carries over, the application
		// protocols do not: net/http writes h2 into the control client's config at its
		// first request, and a relay that accepted it could not take the DERP upgrade.
		cfg.NextProtos = nil
		return cfg
	}
	return nil
}

// NewClientWithCA is NewClient for a control plane whose TLS certificate is signed by
// the CA in caPEM rather than by one the system trusts: a deployment's own CA, or the
// development CA scripts/dev/gen-certs.sh writes.
//
// Only the CAs in caPEM are trusted, not the system roots as well. A node pinned to
// its control plane's CA must not accept a certificate some other CA issued for the
// same name, which is what adding to the system pool would allow.
func NewClientWithCA(serverURL string, caPEM []byte) (*Client, error) {
	return newClientWithCA(serverURL, caPEM, x509.SystemCertPool)
}

func newClientWithCA(serverURL string, caPEM []byte, system func() (*x509.CertPool, error)) (*Client, error) {
	if u, err := url.Parse(serverURL); err != nil || !strings.EqualFold(u.Scheme, "https") {
		return nil, errors.New("a control plane CA was given, but the address is not an https URL")
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("the control plane CA file holds no PEM certificate")
	}

	transport := markedTransport(http.DefaultTransport.(*http.Transport).Clone())
	transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}

	c := NewClient(serverURL)
	c.conns.track(transport)
	c.httpClient.Transport = transport
	c.askStandInWith(caPEM, system)
	return c, nil
}

// RequireHybridTLS makes this client refuse a control plane that does not agree on a
// post-quantum key exchange together with an elliptic curve: TLS 1.3 with ML-KEM. The
// netmap carries pre-shared keys, so a recording of a classical connection would give them
// to whoever breaks the curve later. The relays reached with TransportTLSConfig are held to
// the same. Call it before the first request.
func (c *Client) RequireHybridTLS() error {
	clients := []*http.Client{c.httpClient}
	if c.standInClient != nil {
		clients = append(clients, c.standInClient)
	}
	for _, client := range clients {
		transport, ok := client.Transport.(*http.Transport)
		if !ok {
			return errors.New("this client's TLS cannot be set")
		}
		cfg := &tls.Config{}
		if transport.TLSClientConfig != nil {
			cfg = transport.TLSClientConfig.Clone()
		}
		cfg.MinVersion = tls.VersionTLS13
		cfg.CurvePreferences = []tls.CurveID{tls.X25519MLKEM768, tls.SecP256r1MLKEM768, tls.SecP384r1MLKEM1024}
		transport.TLSClientConfig = cfg
	}
	return nil
}

// newRequest builds a POST carrying the node credential, or the enrolment token
// until the node has a credential.
//
// The token travels in an Authorization header rather than in each request struct.
// Only RegisterRequest has an AuthToken field, so a body-only scheme would leave
// every other endpoint unauthenticated -- which is what left discovery open to any
// caller that could reach the port.
func (c *Client) newRequest(ctx context.Context, path string, body any) (*http.Request, error) {
	c.tokenMu.RLock()
	token := cmp.Or(c.authToken, c.enrolToken)
	c.tokenMu.RUnlock()
	return c.newRequestWithToken(ctx, path, body, token)
}

func (c *Client) setCredential(token string) {
	c.tokenMu.Lock()
	c.authToken = token
	c.tokenMu.Unlock()
}

// dropCredential forgets the credential req carried. A newer one, issued while the control
// plane was refusing the old, stays.
func (c *Client) dropCredential(req *http.Request) {
	c.tokenMu.Lock()
	if req.Header.Get("Authorization") == "Bearer "+c.authToken {
		c.authToken = ""
	}
	c.tokenMu.Unlock()
}

func (c *Client) enrolmentToken() string {
	c.tokenMu.RLock()
	defer c.tokenMu.RUnlock()
	return c.enrolToken
}

func (c *Client) newRequestWithToken(ctx context.Context, path string, body any, token string) (*http.Request, error) {
	if c.urlErr != nil {
		return nil, c.urlErr
	}
	data, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, "POST", fmt.Sprintf("%s%s", c.serverURL, path), bytes.NewReader(data))
	if err != nil {
		return nil, err
	}

	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}

	return req, nil
}

// SetAuthToken sets the fleet-wide enrolment token.
//
// It is sent when enrolling and when listing exit bridges. Once registration has
// issued this node its own credential, every other request carries that instead:
// the enrolment token names no node, and the control plane does not accept it as
// one.
func (c *Client) SetAuthToken(token string) {
	c.tokenMu.Lock()
	c.enrolToken = token
	c.tokenMu.Unlock()
}

// errorFromResponse turns a refused request into an error that carries the control
// plane's reason, so an operator reading the node log sees "this key has been
// revoked" rather than a bare status code.
func errorFromResponse(what string, resp *http.Response) error {
	var body struct {
		Error string `json:"error"`
		Code  string `json:"code"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&body)
	err := fmt.Errorf("%s: status %d", what, resp.StatusCode)
	if body.Error != "" {
		err = fmt.Errorf("%s: status %d: %s", what, resp.StatusCode, body.Error)
	}
	if body.Code == "key_rotated" {
		return &keyRotatedError{err}
	}
	if resp.StatusCode == http.StatusForbidden && excludedCodes[body.Code] {
		return &excludedError{err}
	}
	return err
}

// unknownFor is how long a heartbeat goes without a field that the control plane does not know. An update teaches it.
const unknownFor = 10 * time.Minute

// heartbeatExtra is a report that a control plane may be too old for.
type heartbeatExtra struct {
	field   string // as the control plane names it
	what    string
	refused *atomic.Pointer[string]
	in      func(*HeartbeatRequest) bool
	drop    func(*HeartbeatRequest)
}

// heartbeatExtras lists them from the newest to the oldest.
func (c *Client) heartbeatExtras() []heartbeatExtra {
	type body = HeartbeatRequest
	return []heartbeatExtra{
		{"split_dns", "the state of split DNS", &c.splitRefused,
			func(b *body) bool { return b.SplitDNS != nil }, func(b *body) { b.SplitDNS = nil }},
		{"link_uses", "when the links of the door were used", &c.linksRefused,
			func(b *body) bool { return len(b.LinkUses) > 0 }, func(b *body) { b.LinkUses = nil }},
		{"server_watch", "the state of the watch", &c.watchRefused,
			func(b *body) bool { return b.ServerWatch != nil }, func(b *body) { b.ServerWatch = nil }},
		{"router_port", "the open port of the router", &c.routerRefused,
			func(b *body) bool { return b.RouterPort != nil }, func(b *body) { b.RouterPort = nil }},
		{"wakes", "which computers it can wake", &c.wakesRefused,
			func(b *body) bool {
				return slices.ContainsFunc(b.LANShares, func(s LANShareState) bool { return s.Wakes })
			},
			func(b *body) {
				b.LANShares = slices.Clone(b.LANShares)
				for i := range b.LANShares {
					b.LANShares[i].Wakes = false
				}
			}},
		{"name_filter", "the state of the name filter", &c.filterRefused,
			func(b *body) bool { return b.NameFilter != nil }, func(b *body) { b.NameFilter = nil }},
		{"door_request", "the request of the door", &c.requestRefused,
			func(b *body) bool { return b.DoorRequest != nil }, func(b *body) { b.DoorRequest = nil }},
		{"door_pages", "the pages of the door", &c.pagesRefused,
			func(b *body) bool { return len(b.DoorPages) > 0 }, func(b *body) { b.DoorPages = nil }},
		{"storage", "the alerts of the storage server", &c.storageRefused,
			func(b *body) bool { return len(b.Storage) > 0 }, func(b *body) { b.Storage = nil }},
	}
}

// refusedFields says which fields a refusal names, and by which rule of the contract (contractValidator.js). The answer can
// be read again after it.
func refusedFields(resp *http.Response) map[string]string {
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 256<<10))
	_ = resp.Body.Close()
	resp.Body = io.NopCloser(bytes.NewReader(raw))
	var answer struct {
		Errors []struct{ Pointer, Keyword string } `json:"errors"`
	}
	_ = json.Unmarshal(raw, &answer)
	fields := map[string]string{}
	for _, e := range answer.Errors {
		path := strings.Split(strings.TrimPrefix(e.Pointer, "/"), "/")
		field, whole := path[0], len(path) == 1
		if field == "lan_shares" && len(path) == 3 {
			field, whole = path[2], true
		}
		if rule := e.Keyword; whole {
			fields[field] = rule
		} else if fields[field] == "" {
			fields[field] = "within" // something in it, which another heartbeat may not hold
		}
	}
	return fields
}

// SendHeartbeat sends periodic telemetry and liveness heartbeats
func (c *Client) SendHeartbeat(
	ctx context.Context,
	nodeID string,
	endpoints []EndpointDesc,
	circuits uint32,
	cpu uint32,
	mem uint32,
	bat uint32,
	onBat bool,
) (*HeartbeatResponse, error) {
	return c.SendHeartbeatWithPosture(ctx, nodeID, endpoints, circuits, cpu, mem, bat, onBat, nil)
}

// SendHeartbeatWithPosture sends heartbeat including continuous posture attestation telemetry
func (c *Client) SendHeartbeatWithPosture(
	ctx context.Context,
	nodeID string,
	endpoints []EndpointDesc,
	circuits uint32,
	cpu uint32,
	mem uint32,
	bat uint32,
	onBat bool,
	post *posture.PeerAttestation,
	decorate ...func(*HeartbeatRequest),
) (*HeartbeatResponse, error) {
	telemetry, err := c.nativeTelemetry()
	if err != nil {
		// A measurement failure must not suppress liveness, policy or revocations.
		// Omit the observation so its server freshness expires independently.
		log.Printf("[CONTROL] Native telemetry unavailable: %v", err)
	}
	reqBody := HeartbeatRequest{
		Telemetry:       telemetry,
		NodeID:          nodeID,
		Endpoints:       endpoints,
		ActiveCircuits:  circuits,
		CPUUsagePct:     cpu,
		MemoryUsageMB:   mem,
		BatteryLevelPct: bat,
		OnBatteryPower:  onBat,
		RTTMillis:       c.lastRTTMillis(),
		Posture:         post,
	}
	for _, add := range decorate {
		if add != nil {
			add(&reqBody)
		}
	}

	extras := c.heartbeatExtras()
	for _, extra := range extras {
		if until, ok := c.unknown.Load(extra.field); ok && time.Now().Before(until.(time.Time)) {
			extra.drop(&reqBody)
		}
	}

	req, resp, err := c.postHeartbeat(ctx, reqBody)
	if err != nil {
		return nil, err
	}
	// A control plane from before a report was known refuses the whole heartbeat, and with it the way revocations arrive.
	// It names what it does not know, and only that is left out. Where it names nothing, the newest report goes first.
	for resp.StatusCode == http.StatusBadRequest {
		named := refusedFields(resp)
		drop := slices.DeleteFunc(slices.Clone(extras), func(e heartbeatExtra) bool { return !e.in(&reqBody) || named[e.field] == "" })
		if len(drop) == 0 {
			next := slices.IndexFunc(extras, func(e heartbeatExtra) bool { return e.in(&reqBody) })
			if next < 0 {
				break
			}
			drop = extras[next : next+1]
		}
		answer := errorFromResponse("", resp).Error()
		_ = resp.Body.Close()
		for _, extra := range drop {
			reason := "the control plane refused a heartbeat with " + extra.what + answer
			if last := extra.refused.Swap(&reason); last == nil || *last != reason {
				log.Printf("[CONTROL] %s; heartbeats go without them", reason)
			}
			if named[extra.field] == "additionalProperties" {
				c.unknown.Store(extra.field, time.Now().Add(unknownFor))
			}
			extra.drop(&reqBody)
		}
		if req, resp, err = c.postHeartbeat(ctx, reqBody); err != nil {
			return nil, err
		}
	}
	defer resp.Body.Close()

	// The control plane answers 404 when it has no row for this node. That happens
	// after the control plane database is rebuilt, restored from a backup taken
	// before this node enrolled, or wiped. The node used to log "did not acknowledge
	// heartbeat" once every fifteen seconds forever with no way back: its identity
	// was still valid and nothing ever tried to enrol it again. Naming the condition
	// is what lets the caller recover from it.
	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNodeUnknown
	}
	if resp.StatusCode == http.StatusUnauthorized {
		c.dropCredential(req)
		return nil, ErrUnauthorized
	}
	if resp.StatusCode == http.StatusConflict {
		var conflict struct {
			Error string `json:"error"`
			Code  string `json:"code"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&conflict)
		if conflict.Code == "native_telemetry_session_changed" {
			return nil, fmt.Errorf("%w: native telemetry session changed", ErrUnauthorized)
		}
		return nil, fmt.Errorf("heartbeat refused: status 409: %s", conflict.Error)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errorFromResponse("heartbeat refused", resp)
	}

	var hbResp HeartbeatResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&hbResp); err != nil {
		return nil, err
	}

	if hbResp.NewCredential != "" {
		c.setCredential(hbResp.NewCredential)
	}

	return &hbResp, nil
}

func (c *Client) postHeartbeat(ctx context.Context, body HeartbeatRequest) (*http.Request, *http.Response, error) {
	req, err := c.newRequest(ctx, "/v4/control/heartbeat", body)
	if err != nil {
		return nil, nil, err
	}
	// Measured around the request itself, so it covers the network path plus the
	// control plane's own handling. The result is carried on the next heartbeat:
	// this one's body is already sealed.
	sentAt := time.Now()
	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, nil, err
	}
	c.recordRTT(time.Since(sentAt))
	return req, resp, nil
}

// GetChallenge requests a single-use challenge nonce from the control plane
func (c *Client) GetChallenge(ctx context.Context) (*ChallengeResponse, error) {
	req, err := c.newRequest(ctx, "/v4/control/challenge", ChallengeRequest{})
	if err != nil {
		return nil, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, fmt.Errorf("control plane challenge request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("control plane challenge returned status %d", resp.StatusCode)
	}

	var chResp ChallengeResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&chResp); err != nil {
		return nil, err
	}

	return &chResp, nil
}

// registrationProof is HMAC-SHA256(key, nonce || node public key || role). The role
// is covered so that a proof made for one role cannot enrol the key as another.
func registrationProof(derivedKey, nonce []byte, nodePub [crypto.KeySize]byte, role string) []byte {
	mac := hmac.New(sha256.New, derivedKey)
	mac.Write(nonce)
	mac.Write(nodePub[:])
	mac.Write([]byte(role))
	return mac.Sum(nil)
}

// proofFromChallenge answers a challenge: HMAC(HKDF(X25519(node private, control plane public)),
// nonce || node public || role). Only the holder of the private key can compute it, and the role
// is covered, so a proof made for one purpose is no proof for another.
func proofFromChallenge(ch *ChallengeResponse, nodePriv, nodePub [crypto.KeySize]byte, role string) (string, error) {
	rawCpPub, err := hex.DecodeString(ch.ControlPlanePubHex)
	if err != nil || len(rawCpPub) != 32 {
		return "", fmt.Errorf("invalid control plane public key: %v", err)
	}
	sharedSecret, err := curve25519.X25519(nodePriv[:], rawCpPub)
	if err != nil {
		return "", fmt.Errorf("Diffie-Hellman derivation failed: %w", err)
	}
	hkdfReader := hkdf.New(sha256.New, sharedSecret, nil, []byte("neronet/v4/register"))
	derivedKey := make([]byte, 32)
	if _, err := io.ReadFull(hkdfReader, derivedKey); err != nil {
		return "", fmt.Errorf("HKDF key derivation failed: %w", err)
	}
	nonceBytes, err := hex.DecodeString(ch.Nonce)
	if err != nil {
		return "", fmt.Errorf("invalid nonce hex: %w", err)
	}
	return hex.EncodeToString(registrationProof(derivedKey, nonceBytes, nodePub, role)), nil
}

// ProveKey fetches a challenge and proves possession of the private key for a purpose other than
// registering (the app's sign-in). The nonce and proof go to the endpoint that asked for them.
func (c *Client) ProveKey(ctx context.Context, nodePriv, nodePub [crypto.KeySize]byte, role string) (nonce, proof string, err error) {
	ch, err := c.GetChallenge(ctx)
	if err != nil {
		return "", "", fmt.Errorf("failed fetching challenge: %w", err)
	}
	proof, err = proofFromChallenge(ch, nodePriv, nodePub, role)
	if err != nil {
		return "", "", err
	}
	return ch.Nonce, proof, nil
}

// RegisterWithProof enrols a node using the ADR 0017 challenge-response proof of
// possession. It is the only way to register: the control plane refuses a
// registration that does not prove the node holds its private key.
//
// enrolmentString is a pre-auth key, optionally as "nnk1:<key>:<control plane
// fingerprint>". It may be empty when the fleet enrolment token is set, or when this
// key is already enrolled.
func (c *Client) RegisterWithProof(
	ctx context.Context,
	nodePriv [crypto.KeySize]byte,
	nodePub [crypto.KeySize]byte,
	role string,
	endpoints []EndpointDesc,
	capability CapabilityDesc,
	enrolmentString string,
) (*RegisterResponse, error) {
	var preauthKey string
	var expectedFingerprint string

	trimmedEnrol := strings.TrimSpace(enrolmentString)
	if strings.HasPrefix(trimmedEnrol, "nnk1:") {
		parts := strings.Split(trimmedEnrol, ":")
		if len(parts) >= 2 {
			preauthKey = parts[1]
		}
		if len(parts) >= 3 {
			expectedFingerprint = parts[2]
		}
	} else {
		preauthKey = trimmedEnrol
	}

	ch, err := c.GetChallenge(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed fetching challenge: %w", err)
	}

	rawCpPub, err := hex.DecodeString(ch.ControlPlanePubHex)
	if err != nil || len(rawCpPub) != 32 {
		return nil, fmt.Errorf("invalid control plane public key: %v", err)
	}

	if expectedFingerprint != "" {
		hash := sha256.Sum256(rawCpPub)
		actualFingerprint := hex.EncodeToString(hash[:])
		if !strings.EqualFold(actualFingerprint, expectedFingerprint) {
			// The expected value comes from the enrolment string, which also carries the
			// pre-auth key, so it is not repeated in an error that ends up in the log.
			return nil, fmt.Errorf("control plane fingerprint mismatch: %s is not the one in the enrolment string", actualFingerprint)
		}
	}

	proofHex, err := proofFromChallenge(ch, nodePriv, nodePub, role)
	if err != nil {
		return nil, err
	}

	reqBody := RegisterRequest{
		PublicKeyHex:  hex.EncodeToString(nodePub[:]),
		Role:          role,
		Endpoints:     endpoints,
		AuthToken:     c.enrolmentToken(),
		ClientVersion: ClientVersion,
		Capability:    capability,
		PreAuthKey:    preauthKey,
		Nonce:         ch.Nonce,
		Proof:         proofHex,
	}

	// Registration always carries the enrolment token, never a credential from an
	// earlier registration: that one may belong to a registration the control plane
	// no longer has, and the proof, not the credential, is what identifies the node.
	req, err := c.newRequestWithToken(ctx, "/v4/control/register", reqBody, reqBody.AuthToken)
	if err != nil {
		return nil, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, fmt.Errorf("control plane register failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, errorFromResponse("control plane refused registration", resp)
	}

	var regResp RegisterResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&regResp); err != nil {
		return nil, err
	}

	if regResp.Credential != "" {
		c.setCredential(regResp.Credential)
	}
	c.telemetryMu.Lock()
	c.telemetrySession = regResp.TelemetrySession
	c.telemetrySeq = 0
	c.telemetryMu.Unlock()

	return &regResp, nil
}

// DiscoverExitBridges queries candidate exit bridges
func (c *Client) DiscoverExitBridges(
	ctx context.Context,
	country string,
	asn uint32,
	ipClass string,
	limit int,
) ([]DiscoveredBridgeInfo, error) {
	reqBody := DiscoverRequest{
		TargetCountry: country,
		TargetASN:     asn,
		IPClass:       ipClass,
		Limit:         limit,
	}

	req, err := c.newRequest(ctx, "/v4/control/discover", reqBody)
	if err != nil {
		return nil, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	var discResp DiscoverResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&discResp); err != nil {
		return nil, err
	}

	return discResp.Bridges, nil
}

// RequestCircuitPath obtains a 3-hop onion circuit path from the control plane
func (c *Client) RequestCircuitPath(ctx context.Context, country string) (*CircuitResponse, error) {
	reqBody := CircuitRequest{
		TargetCountry: country,
		HopCount:      3,
	}

	req, err := c.newRequest(ctx, "/v4/control/circuit", reqBody)
	if err != nil {
		return nil, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, errors.New("failed to build circuit path from control plane")
	}

	var circResp CircuitResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&circResp); err != nil {
		return nil, err
	}

	return &circResp, nil
}

// ErrChangesUnsupported is AwaitChange's answer from a control plane that predates it.
var ErrChangesUnsupported = errors.New("the control plane does not announce changes")

// changesHold is how long the control plane holds AwaitChange open.
const changesHold = 20 * time.Second

// AwaitChange returns the control plane's netmap version as soon as it differs from seen, or seen itself after the
// control plane's hold time.
func (c *Client) AwaitChange(ctx context.Context, seen uint64) (uint64, error) {
	req, err := c.newRequest(ctx, "/v4/control/changes", ChangesRequest{NetmapVersion: seen})
	if err != nil {
		return 0, err
	}
	long := *c.httpClient
	long.Timeout = changesHold + 10*time.Second
	resp, err := c.do(&long, req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound, http.StatusMethodNotAllowed:
		return 0, ErrChangesUnsupported
	default:
		return 0, errorFromResponse("waiting for a change refused", resp)
	}
	var out ChangesResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&out); err != nil {
		return 0, err
	}
	return out.NetmapVersion, nil
}

// ProbePollHold is how long the control plane holds a probe poll open; the client waits a
// little longer before it gives up on the connection.
const ProbePollHold = 20 * time.Second

// PollProbes asks the control plane for connection tests to run. The call returns as soon
// as one exists, or with none after the control plane's hold time. A gateway calls it in a
// loop; it uses its own client so the 10 second request timeout does not cut the hold.
func (c *Client) PollProbes(ctx context.Context) ([]ProbeRequest, error) {
	req, err := c.newRequest(ctx, "/v4/control/probe/poll", struct{}{})
	if err != nil {
		return nil, err
	}
	long := *c.httpClient
	long.Timeout = ProbePollHold + 10*time.Second
	resp, err := c.do(&long, req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, errorFromResponse("probe poll refused", resp)
	}
	var out ProbePollResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return nil, err
	}
	return out.Requests, nil
}

// SendProbeResult reports the outcome of one connection test.
func (c *Client) SendProbeResult(ctx context.Context, result ProbeResult) error {
	req, err := c.newRequest(ctx, "/v4/control/probe/result", result)
	if err != nil {
		return err
	}
	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errorFromResponse("probe result refused", resp)
	}
	return nil
}

// SendServiceCheck reports whether a service that somebody cannot open answers.
func (c *Client) SendServiceCheck(ctx context.Context, result ServiceCheckResult) error {
	req, err := c.newRequest(ctx, "/v4/control/service-check", result)
	if err != nil {
		return err
	}
	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return errorFromResponse("service check refused", resp)
	}
	return nil
}

// ReportDecoys tells the control plane how the decoys of this node are and who tried them.
func (c *Client) ReportDecoys(ctx context.Context, report DecoyReport) error {
	req, err := c.newRequest(ctx, "/v4/control/decoys", report)
	if err != nil {
		return err
	}
	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return errorFromResponse("decoy report refused", resp)
	}
	return nil
}

// maxNameListBytes is far above the largest compressed list of names.
const maxNameListBytes = 32 << 20

// nameListTime is enough for a few megabytes over a slow line.
const nameListTime = 3 * time.Minute

// NameList fetches a list of names by the SHA-256 of its text (ADR 0072). What comes back is compressed with gzip, and
// whoever asked has to check it against the hash.
func (c *Client) NameList(ctx context.Context, sha256 string) ([]byte, error) {
	req, err := c.newRequest(ctx, "/v4/control/name-list", NameListRequest{SHA256: sha256})
	if err != nil {
		return nil, err
	}
	long := *c.httpClient
	long.Timeout = nameListTime
	resp, err := c.do(&long, req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, errorFromResponse("list of names refused", resp)
	}
	return io.ReadAll(io.LimitReader(resp.Body, maxNameListBytes))
}

// SyncACLs retrieves compiled ACL filter table for a client node
func (c *Client) SyncACLs(ctx context.Context, nodeID string, currentEpoch uint64) (*acl.CompiledPeerPolicy, uint64, error) {
	reqBody := ACLSyncRequest{
		NodeID:      nodeID,
		PolicyEpoch: currentEpoch,
	}

	req, err := c.newRequest(ctx, "/v4/control/sync-acls", reqBody)
	if err != nil {
		return nil, 0, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, 0, fmt.Errorf("sync ACLs failed with status %d", resp.StatusCode)
	}

	var syncResp ACLSyncResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&syncResp); err != nil {
		return nil, 0, err
	}

	return syncResp.Policy, syncResp.NewPolicyEpoch, nil
}

// SyncRoutes retrieves advertised subnet routes for a client node
func (c *Client) SyncRoutes(ctx context.Context, nodeID string, currentEpoch uint64) ([]*routes.NetworkRoute, uint64, error) {
	reqBody := RouteSyncRequest{
		NodeID:     nodeID,
		RouteEpoch: currentEpoch,
	}

	req, err := c.newRequest(ctx, "/v4/control/sync-routes", reqBody)
	if err != nil {
		return nil, 0, err
	}

	resp, err := c.do(c.httpClient, req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, 0, fmt.Errorf("sync routes failed with status %d", resp.StatusCode)
	}

	var syncResp RouteSyncResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, maxAnswerBytes)).Decode(&syncResp); err != nil {
		return nil, 0, err
	}

	return syncResp.Routes, syncResp.NewRouteEpoch, nil
}

// markedTransport makes the sockets of t carry the service's packet mark (see pkg/sockmark), so that the
// kill switch lets the control plane through.
func markedTransport(t *http.Transport) *http.Transport {
	d := sockmark.Dialer()
	d.Timeout = 30 * time.Second
	d.KeepAlive = 30 * time.Second
	t.DialContext = d.DialContext
	return t
}

// NetworkChanged leaves the connections of the network the node was on: requests in flight end with an error now
// rather than at their timeout, and the next ones connect anew.
func (c *Client) NetworkChanged() { c.conns.closeAll() }

// openConns are the client's live connections.
type openConns struct {
	mu   sync.Mutex
	live map[*trackedConn]struct{}
}

type trackedConn struct {
	net.Conn
	of *openConns
}

func (c *trackedConn) Close() error {
	c.of.mu.Lock()
	delete(c.of.live, c)
	c.of.mu.Unlock()
	return c.Conn.Close()
}

func (o *openConns) closeAll() {
	o.mu.Lock()
	all := make([]*trackedConn, 0, len(o.live))
	for c := range o.live {
		all = append(all, c)
	}
	o.mu.Unlock()
	for _, c := range all {
		_ = c.Close()
	}
}

// track makes t register the connections it opens.
func (o *openConns) track(t *http.Transport) {
	dial := t.DialContext
	t.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		c, err := dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		tracked := &trackedConn{Conn: c, of: o}
		o.mu.Lock()
		if o.live == nil {
			o.live = map[*trackedConn]struct{}{}
		}
		o.live[tracked] = struct{}{}
		o.mu.Unlock()
		return tracked, nil
	}
}
