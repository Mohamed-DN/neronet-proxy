package control

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/sovereign/proxy/v4/pkg/acl"
	"github.com/sovereign/proxy/v4/pkg/crypto"
	"github.com/sovereign/proxy/v4/pkg/posture"
	"github.com/sovereign/proxy/v4/pkg/routes"
	"github.com/sovereign/proxy/v4/pkg/standin"
)

// GenerateNodeID formats static public key into hex Node ID
func GenerateNodeID(pubKey [crypto.KeySize]byte) string {
	return fmt.Sprintf("pk_%x", pubKey[:8])
}

// KeyFingerprint is what a person compares before approving a device: the first 128 bits of the SHA-256 of its
// public key, in groups of four hex digits. The console shows the same text (keyFingerprint in routes/nodes.js).
// The node id will not do: it is 64 bits of the key itself, short enough to look for another key that has it.
func KeyFingerprint(pubKey [crypto.KeySize]byte) string {
	sum := sha256.Sum256(pubKey[:])
	groups := make([]string, 8)
	for i := range groups {
		groups[i] = hex.EncodeToString(sum[2*i : 2*i+2])
	}
	return strings.Join(groups, "-")
}

// EndpointDesc describes an address endpoint
type EndpointDesc struct {
	IPAddress        string `json:"ip_address"`
	Port             uint32 `json:"port"`
	Protocol         string `json:"protocol"` // "udp", "tcp", "ws", "http3"
	IsSTUNDiscovered bool   `json:"is_stun_discovered"`
}

// UnmarshalJSON unmarshals either an object or a bare "ip:port" string into EndpointDesc
func (e *EndpointDesc) UnmarshalJSON(data []byte) error {
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		host, portStr, err := net.SplitHostPort(s)
		if err != nil {
			return err
		}
		port, err := strconv.ParseUint(portStr, 10, 32)
		if err != nil {
			return err
		}
		e.IPAddress = host
		e.Port = uint32(port)
		e.Protocol = "udp"
		return nil
	}
	type Alias EndpointDesc
	var a Alias
	if err := json.Unmarshal(data, &a); err != nil {
		return err
	}
	*e = EndpointDesc(a)
	return nil
}

// CapabilityDesc describes exit bridge capabilities
type CapabilityDesc struct {
	Enabled      bool     `json:"enabled,omitempty"`
	Transports   []string `json:"transports,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`

	// AwgPort is the UDP port of the gateway's AmneziaWG device, reported together with the
	// "awg-v1" capability (ADR 0036). A port, never a host: the console knows the address.
	AwgPort uint16 `json:"awg_port,omitempty"`

	// VlessPort is the public TCP port of the gateway's VLESS + REALITY terminator, reported
	// together with the "vless-v1" capability (ADR 0036). A port, never a host.
	VlessPort uint16 `json:"vless_port,omitempty"`

	// LANNetworks are the private networks whose things this node may open, reported together with "lan-share-v1"
	// (ADR 0058).
	LANNetworks []string `json:"lan_networks,omitempty" jsonschema:"maxItems=16"`

	// LANWhole says that whoever runs this node also lets it carry those networks whole (ADR 0061).
	LANWhole bool `json:"lan_whole,omitempty"`

	// CountryCode is declared by the operator, not measured. The node has no way to
	// establish where it is.
	CountryCode string `json:"country_code,omitempty"`

	// City, Latitude and Longitude are declared by the operator, not measured, and
	// are omitted from the wire when the operator declared nothing.
	City      string   `json:"city,omitempty"`
	Latitude  *float64 `json:"latitude,omitempty"`
	Longitude *float64 `json:"longitude,omitempty"`

	// ASN is 0 when it was not measured. The node does not resolve its own ASN.
	ASN uint32 `json:"asn,omitempty"`

	// IPClass is "UNKNOWN" unless the operator declares otherwise.
	IPClass string `json:"ip_class,omitempty"` // "RESIDENTIAL", "MOBILE_5G", "DATACENTER", "UNKNOWN"

	// MaxBandwidthKbps is 0 when it was not measured or declared. Nothing on the
	// node measures a line rate.
	MaxBandwidthKbps     uint32 `json:"max_bandwidth_kbps,omitempty"`
	MaxConcurrentStreams uint32 `json:"max_concurrent_streams,omitempty"`
	AllowUDP             bool   `json:"allow_udp,omitempty"`
	ACPowerOnly          bool   `json:"ac_power_only,omitempty"`
}

// RelayDesc represents a known DERP-v4 relay node
type RelayDesc struct {
	RelayID       string               `json:"relay_id"`
	Hostname      string               `json:"hostname"`
	Region        string               `json:"region"`
	TCPPort       uint32               `json:"tcp_port"`
	UDPPort       uint32               `json:"udp_port"`
	PublicKey     [crypto.KeySize]byte `json:"public_key"`
	SupportsHTTP3 bool                 `json:"supports_http3"`
}

// --- Request / Response JSON Structs ---

type ChallengeRequest struct {
	PublicKeyHex string `json:"public_key_hex,omitempty"`
}

type ChallengeResponse struct {
	Nonce              string `json:"nonce"`
	ControlPlanePubHex string `json:"cp_public_key"`
	ExpiresAt          string `json:"expires_at"`
}

type RegisterRequest struct {
	PublicKeyHex  string         `json:"public_key_hex"`
	Role          string         `json:"role,omitempty"`
	Endpoints     []EndpointDesc `json:"endpoints,omitempty"`
	AuthToken     string         `json:"auth_token,omitempty"`
	ClientVersion string         `json:"client_version,omitempty"`
	OSArch        string         `json:"os_arch,omitempty"`
	Capability    CapabilityDesc `json:"capability,omitempty"`
	PreAuthKey    string         `json:"preauth_key,omitempty"`
	Nonce         string         `json:"nonce,omitempty"`
	Proof         string         `json:"proof,omitempty"`
}

type RegisterResponse struct {
	AssignedNodeID      string       `json:"assigned_node_id"`
	OverlayIPv4         string       `json:"overlay_ipv4"`
	OverlayIPv6         string       `json:"overlay_ipv6"`
	Relays              []*RelayDesc `json:"relays"`
	LeaseExpiryUTC      uint64       `json:"lease_expiry_utc"`
	NetworkPSKHex       string       `json:"network_psk_hex"`
	PolicyEpoch         uint64       `json:"policy_epoch"`
	RouteEpoch          uint64       `json:"route_epoch"`
	Credential          string       `json:"credential,omitempty"`
	CredentialExpiresAt string       `json:"credential_expires_at,omitempty"`
	TelemetrySession    string       `json:"telemetry_session,omitempty"`
}

// NativeTelemetry carries cumulative wireguard-go device counters, not byte rates
// or application payload sizes. Decimal strings preserve all uint64 values in JS.
// The control plane assigns SessionID at registration; only newer sequences can
// replace its observation. CounterEpoch changes when the measured peer set or any
// peer counter resets. Memory is Go runtime Sys, not host RAM or a percentage.
type NativeTelemetry struct {
	Version               uint32 `json:"version"`
	SessionID             string `json:"session_id"`
	Sequence              string `json:"sequence"`
	CounterEpoch          string `json:"counter_epoch"`
	Source                string `json:"source"`
	TrafficAvailable      bool   `json:"traffic_available"`
	RxBytes               string `json:"rx_bytes,omitempty"`
	TxBytes               string `json:"tx_bytes,omitempty"`
	MemoryRuntimeSysBytes string `json:"memory_runtime_sys_bytes"`
}

type HeartbeatRequest struct {
	Telemetry       *NativeTelemetry `json:"telemetry,omitempty"`
	NodeID          string           `json:"node_id"`
	SequenceNum     uint64           `json:"sequence_num,omitempty"`
	Endpoints       []EndpointDesc   `json:"endpoints,omitempty"`
	ActiveCircuits  uint32           `json:"active_circuits,omitempty"`
	TxBytesSec      uint32           `json:"tx_bytes_sec,omitempty"`
	RxBytesSec      uint32           `json:"rx_bytes_sec,omitempty"`
	CPUUsagePct     uint32           `json:"cpu_usage_pct,omitempty"`
	MemoryUsageMB   uint32           `json:"memory_usage_mb,omitempty"`
	BatteryLevelPct uint32           `json:"battery_level_pct,omitempty"`
	OnBatteryPower  bool             `json:"on_battery_power,omitempty"`

	// RTTMillis is the round trip the node measured on its previous heartbeat.
	// It is the one latency figure a node can obtain without extra traffic, and it
	// is what the console's per-country latency column reports; before this existed
	// the column had nothing behind it and the control plane substituted a constant.
	// Zero means not yet measured, which is the case on the first heartbeat.
	RTTMillis uint32 `json:"rtt_ms,omitempty"`

	Posture *posture.PeerAttestation `json:"posture,omitempty"`

	// The version makes an absent/empty homes list an explicit withdrawal. Legacy
	// nodes omit the version and remain UDP-only.
	TransportReportVersion string                `json:"transport_report_version,omitempty"`
	RelayHomes             []RelayHome           `json:"relay_homes,omitempty"`
	PeerPaths              []PeerPathObservation `json:"peer_paths,omitempty"`

	// ClientTransport is what an app device says about its own connection: the method it is using now and,
	// when it has an exit, whether that exit is answering. Only the app reports it. The console shows it to
	// the device's owner and to administrators and never uses it to decide what a device may do.
	ClientTransport *ClientTransport `json:"client_transport,omitempty"`

	// LANShares says how the things this node opens are doing. Absent when it opens none.
	LANShares []LANShareState `json:"lan_shares,omitempty" jsonschema:"maxItems=64"`

	// DoorPages says how the web pages of the door on this computer are doing (ADR 0064). Absent when it opens none.
	DoorPages []DoorPageState `json:"door_pages,omitempty" jsonschema:"maxItems=256"`

	// DoorRequest is what the door on this computer asks its certificate with (ADR 0066). Absent when it asks for none.
	DoorRequest *DoorRequest `json:"door_request,omitempty"`

	// LinkUses says when each link of the door on this computer was last used (ADR 0092). Absent when none was.
	LinkUses []LinkUse `json:"link_uses,omitempty" jsonschema:"maxItems=256"`

	// NameFilter says how the filter for names is doing (ADR 0072), and nothing of what was asked. Absent without one.
	NameFilter *NameFilterState `json:"name_filter,omitempty"`

	// SplitDNS says whether the resolver of the home answers (ADR 0105), and nothing of what was asked. Absent without one.
	SplitDNS *SplitDNSState `json:"split_dns,omitempty"`

	// RouterPort says what became of NetmapSelf.RouterPort. Absent while that is off.
	RouterPort *RouterPortState `json:"router_port,omitempty"`

	// ServerWatch goes with every heartbeat of a node that can tell the administrators when the server does not answer
	// (ADR 0085), whether it was chosen for it or not.
	ServerWatch *WatchReport `json:"server_watch,omitempty"`

	// Storage is what the storage servers on this computer last said is wrong (ADR 0059). A server that has not spoken
	// for five minutes, or two hours after it said that it ends, is left out, and absent is not the same as an empty list.
	Storage []StorageReport `json:"storage,omitempty" jsonschema:"maxItems=4"`
}

// StorageReport is the whole list of one storage server. The time is an age, because the node's clock may be wrong.
type StorageReport struct {
	Server     string           `json:"server" jsonschema:"maxLength=64,pattern=^[A-Za-z0-9_-]+$"`
	AgeSeconds int              `json:"age_seconds" jsonschema:"minimum=0,maximum=7200"`
	Open       []StorageProblem `json:"open" jsonschema:"maxItems=256"`
	// Ends says that the server went silent on purpose: "off" for good, "stopped" for a while.
	Ends string `json:"ends,omitempty" jsonschema:"enum=off,enum=stopped"`
}

// StorageProblem is one thing that is wrong now. The codes are the storage server's and never change meaning; the
// schema does not list them, because a console may be older than the storage server. Subject is a made-up id
// that stays the same across lists and restarts: it says that two problems are about the same data, not which.
type StorageProblem struct {
	Code     string `json:"code" jsonschema:"maxLength=48,pattern=^[a-z0-9-]+$"`
	Severity string `json:"severity" jsonschema:"maxLength=16,pattern=^[a-z0-9-]+$"`
	Since    int64  `json:"since" jsonschema:"minimum=0,maximum=9007199254740991"`
	Subject  string `json:"subject" jsonschema:"maxLength=64,pattern=^[A-Za-z0-9_-]+$"`
}

// Values of ClientTransport. The console stores exactly these. The wire schema only bounds the strings
// (short, lowercase, digits, underscore) and does not list the values: a console older than the app must
// still accept the heartbeat and merely ignore a value it does not know (services/ClientTransport.js).
const (
	ClientMethodUDP   = "udp"
	ClientMethodRelay = "relay"

	// Why the app left UDP (empty while it is on UDP).
	UDPFailedNoHandshake = "no_handshake" // UDP was tried at connect and no peer answered
	UDPFailedWentQuiet   = "went_quiet"   // UDP worked, then no peer handshook for a long time
	UDPFailedNotAllowed  = "not_allowed"  // the policy offers no UDP to this device
	UDPFailedError       = "error"        // UDP failed some other way

	// The state of the exit the app chose.
	ExitStateWaiting      = "waiting"       // chosen, not yet in the netmap
	ExitStateActive       = "active"        // in the netmap, nothing measured yet
	ExitStateAnswering    = "answering"     // it completed a WireGuard handshake recently
	ExitStateNotAnswering = "not_answering" // in the netmap and no recent handshake
)

// ClientTransport is the app's own connection method (heartbeat field client_transport).
type ClientTransport struct {
	Method          string `json:"method" jsonschema:"minLength=1,maxLength=32,pattern=^[a-z0-9_]+$"`
	SinceUnix       int64  `json:"since_unix" jsonschema:"minimum=0,maximum=9007199254740991"`
	UDPFailedReason string `json:"udp_failed_reason,omitempty" jsonschema:"maxLength=32,pattern=^[a-z0-9_]+$"`
	ExitState       string `json:"exit_state,omitempty" jsonschema:"maxLength=32,pattern=^[a-z0-9_]+$"`
}

type RelayHome struct {
	RelayID        string `json:"relay_id"`
	ObservedAtUnix int64  `json:"observed_at_unix"`
}

// PeerPathObservation is reported by the node, from authenticated WireGuard state.
// WG counters cover the session across paths; they are not relay byte counters.
// They are cumulative uint64 values sent as decimal strings, as NativeTelemetry
// does: the control plane is JavaScript, and a JSON number above 2^53 is rounded.
type PeerPathObservation struct {
	PeerID            string `json:"peer_id"`
	Transport         string `json:"transport,omitempty"`
	RelayID           string `json:"relay_id,omitempty"`
	LastHandshakeUnix *int64 `json:"last_handshake_unix" jsonschema:"nullable"`
	WGRxBytes         string `json:"wg_rx_bytes"`
	WGTxBytes         string `json:"wg_tx_bytes"`
	ObservedAtUnix    int64  `json:"observed_at_unix"`
	State             string `json:"state"`
	Reason            string `json:"reason,omitempty"`
	// RTTMillis is a ping this gateway sent through its own tunnel to the peer, and
	// RTTObservedAtUnix is when it was sent. A reply gives a number; a ping that got no
	// answer in the timeout gives a null RTTMillis with its time (no reply, never a
	// number and never "offline"); no time at all means the peer was not pinged. Only a
	// profile device (ADR 0029) is pinged today: the console believes the sample only
	// from the gateway that serves the device.
	RTTMillis         *float64 `json:"rtt_ms" jsonschema:"nullable"`
	RTTObservedAtUnix *int64   `json:"rtt_observed_at_unix,omitempty"`
}

// ChangesRequest is the body of POST /v4/control/changes, which the control plane holds open until its netmap
// version differs from the one the node has seen or its hold time ends. ChangesResponse is the answer.
type ChangesRequest struct {
	NetmapVersion uint64 `json:"netmap_version"`
}

// ChangesResponse carries the version alone. What changed reaches the node by its heartbeat and netmap.
type ChangesResponse struct {
	NetmapVersion uint64 `json:"netmap_version"`
}

// ProbeRequest is one connection test the console asked for (ADR 0042): ping this
// device now. PeerID is a node id from the gateway's own netmap; the console cannot name
// an address.
type ProbeRequest struct {
	RequestID string `json:"request_id"`
	PeerID    string `json:"peer_id"`
}

// ProbePollResponse answers POST /v4/control/probe/poll, which the control plane holds
// open until a request exists or its hold time ends (then Requests is empty).
type ProbePollResponse struct {
	Requests []ProbeRequest `json:"requests"`
}

// ProbeResult is the gateway's answer to one ProbeRequest. RTTMillis is set only when
// the device replied.
type ProbeResult struct {
	RequestID string   `json:"request_id"`
	Replied   bool     `json:"replied"`
	RTTMillis *float64 `json:"rtt_ms,omitempty"`
}

// LANShare is one thing of a node's own network, a printer or a camera: Port of the node leads to HostPort of Host.
type LANShare struct {
	Port     uint16 `json:"port" jsonschema:"minimum=1,maximum=65535"`
	Host     string `json:"host" jsonschema:"maxLength=15"`
	HostPort uint16 `json:"host_port" jsonschema:"minimum=1,maximum=65535"`
	// Wake has the node wake the thing when somebody opens it and it does not answer (ADR 0073).
	Wake bool `json:"wake,omitempty"`
}

// LANNetwork is a whole network of a node's home (ADR 0061). Network is it at home, Mapped the range of the mesh that
// stands for it, of the same size.
type LANNetwork struct {
	Network string      `json:"network" jsonschema:"maxLength=18"`
	Mapped  string      `json:"mapped" jsonschema:"maxLength=18"`
	Clients []LANClient `json:"clients"`
}

// LANClient is a device that may use a LANNetwork. The first rule that matches decides, and none is a yes. They name
// addresses of the mapped range.
type LANClient struct {
	NodeID    string         `json:"node_id"`
	Addresses []string       `json:"addresses"`
	Rules     []InternetRule `json:"rules,omitempty"`
	// Until is when this ends, as acl.CompiledFilterRule.Until.
	Until string `json:"until,omitempty" jsonschema:"format=date-time"`
}

// LANAccess is a home network behind another node that a device may use.
type LANAccess struct {
	Mapped string         `json:"mapped" jsonschema:"maxLength=18"`
	Rules  []InternetRule `json:"rules,omitempty"`
	Names  []LANName      `json:"names,omitempty"`
	// Until is when this ends, as acl.CompiledFilterRule.Until.
	Until string `json:"until,omitempty" jsonschema:"format=date-time"`
}

// LANName is the full mesh name of a thing in a home network, and its address in the mapped range.
type LANName struct {
	Name    string `json:"name"`
	Address string `json:"address" jsonschema:"maxLength=15"`
}

// LANShareState is what became of a LANShare: "answers", "no_answer", "port_in_use" or "not_offered".
type LANShareState struct {
	Port  uint16 `json:"port" jsonschema:"minimum=1,maximum=65535"`
	State string `json:"state" jsonschema:"maxLength=32,pattern=^[a-z_]+$"`
	// Wakes says that the node knows how to wake it. Sent only for a share with Wake.
	Wakes bool `json:"wakes,omitempty"`
}

// DecoyReport is the body of POST /v4/control/decoys (ADR 0055): the decoys of this node as they are, and what
// happened to them since the last report that arrived. Times are ages, because the node's clock may be wrong.
type DecoyReport struct {
	Active []uint16 `json:"active" jsonschema:"maxItems=16"`
	// InUse names the ports the node left alone because something listens there.
	InUse   []uint16     `json:"in_use" jsonschema:"maxItems=16"`
	Touches []DecoyTouch `json:"touches" jsonschema:"maxItems=1024"`
}

// NameListRequest is the body of POST /v4/control/name-list (ADR 0072), answered with the list compressed with gzip.
type NameListRequest struct {
	SHA256 string `json:"sha256" jsonschema:"pattern=^[0-9a-f]{64}$"`
}

// DecoyTouch is what one device did to one decoy: how often it opened a connection, and how often it then sent data.
type DecoyTouch struct {
	PeerAddress     string `json:"peer_address" jsonschema:"maxLength=45"`
	Port            uint16 `json:"port" jsonschema:"minimum=1,maximum=65535"`
	Opened          uint32 `json:"opened" jsonschema:"minimum=0,maximum=4294967295"`
	Spoke           uint32 `json:"spoke" jsonschema:"minimum=0,maximum=4294967295"`
	FirstSecondsAgo uint32 `json:"first_seconds_ago" jsonschema:"minimum=0,maximum=4294967295"`
	LastSecondsAgo  uint32 `json:"last_seconds_ago" jsonschema:"minimum=0,maximum=4294967295"`
}

// RelayAdmissionSnapshot is the service-only answer of POST /v4/control/relay/admission:
// the WireGuard public keys (hex) a DERP relay may admit. Its expiry is absolute,
// generated_at_unix + max_staleness_seconds: failing to refresh cannot prolong it. While nobody
// answers at all it is max_silence_seconds instead, which the relay limits itself; 0 or absent is no longer life.
// A key here grants a relay session, never a peer; peers come only from the netmap.
type RelayAdmissionSnapshot struct {
	Keys                []string `json:"keys"`
	GeneratedAtUnix     int64    `json:"generated_at_unix"`
	MaxStalenessSeconds int64    `json:"max_staleness_seconds"`
	MaxSilenceSeconds   int64    `json:"max_silence_seconds,omitempty"`
}

type RelayCandidate struct {
	RelayID    string `json:"relay_id"`
	URL        string `json:"url"`
	Capability string `json:"capability"`
}

type HeartbeatResponse struct {
	Acknowledged     bool     `json:"acknowledged"`
	ForceRekey       bool     `json:"force_rekey"`
	DrainAndExit     bool     `json:"drain_and_exit"`
	RevokedKeys      []string `json:"revoked_keys"`
	IsQuarantined    bool     `json:"is_quarantined"`
	QuarantineReason string   `json:"quarantine_reason,omitempty"`
	PolicyEpoch      uint64   `json:"policy_epoch"`
	RouteEpoch       uint64   `json:"route_epoch"`

	// NetmapVersion is the one number a node with a data plane compares against what
	// it holds. It advances on anything that changes who may reach whom: a rule, a
	// route, a registration or removal, a quarantine, a revocation, a health
	// transition, or a peer's endpoints. Zero from a control plane that does not
	// serve netmaps, which is why the node treats zero as "nothing to fetch".
	NetmapVersion       uint64 `json:"netmap_version"`
	NewCredential       string `json:"new_credential,omitempty"`
	CredentialExpiresAt string `json:"credential_expires_at,omitempty"`

	// RotateKey asks the node to replace its key now (RotateKey, ADR 0046). Only a node that
	// announced RotationCapability is asked.
	RotateKey bool `json:"rotate_key,omitempty"`

	// ServiceChecks asks the node to look whether these ports answer (ADR 0079).
	ServiceChecks []ServiceCheck `json:"service_checks,omitempty" jsonschema:"maxItems=8"`

	// ServerWatch is there for the one device that tells the administrators when this server does not answer (ADR 0085). A
	// device that gets none forgets what it had.
	ServerWatch *WatchOrder `json:"server_watch,omitempty"`
	// WakePorts asks the node to wake the things of its home network that these ports lead to (ADR 0084). Only one that
	// announced lan-wake-now-v1 is asked, and it wakes nothing that its network map does not allow to be woken.
	WakePorts []uint16 `json:"wake_ports,omitempty" jsonschema:"maxItems=8"`
}

// WatchReport is what a node holds of a WatchOrder and what it did.
type WatchReport struct {
	Version string `json:"version,omitempty" jsonschema:"maxLength=128,pattern=^[A-Za-z0-9_-]*$"`
	// Ready says that it has messages and knows the addresses of all their push services.
	Ready bool `json:"ready,omitempty"`
	// Told says that the server did not answer for minutes and that at least one message got out. Reported once.
	Told  bool              `json:"told,omitempty"`
	Trial *WatchTrialResult `json:"trial,omitempty"`
}

// WatchTrialResult is how many messages of a trial the push services took.
type WatchTrialResult struct {
	ID   string `json:"id" jsonschema:"maxLength=128,pattern=^[A-Za-z0-9_-]+$"`
	Sent int    `json:"sent" jsonschema:"minimum=0,maximum=20"`
	Of   int    `json:"of" jsonschema:"minimum=0,maximum=20"`
}

// WatchOrder is what the watch sends when the server does not answer. Messages and chats are at most 20 together.
type WatchOrder struct {
	Version string `json:"version"`
	// ToldHeard says that the report of having told is written down. Until then the node repeats it.
	ToldHeard bool `json:"told_heard,omitempty"`
	// Messages are there only when the node reported another version.
	Messages *[]WatchMessage `json:"messages,omitempty" jsonschema:"maxItems=20"`
	// Telegram comes and goes with Messages. Only a node that announced server-watch-telegram-v1 is given one.
	Telegram *WatchTelegram `json:"telegram,omitempty"`
	// QuietSeconds says that the server is about to stop on purpose, and for how long that is no news.
	QuietSeconds int         `json:"quiet_seconds,omitempty" jsonschema:"minimum=0,maximum=1800"`
	Trial        *WatchTrial `json:"trial,omitempty"`
}

// WatchTrial is sent at once, to see that it arrives.
type WatchTrial struct {
	ID       string         `json:"id"`
	Messages []WatchMessage `json:"messages" jsonschema:"maxItems=20"`
	Telegram *WatchTelegram `json:"telegram,omitempty"`
}

// WatchTelegram is what the watch says with a bot that is for the watch alone (ADR 0087). Telegram takes nothing made ready
// beforehand, so this holds the token of the bot, which is a secret.
type WatchTelegram struct {
	Token string             `json:"token" jsonschema:"maxLength=90"`
	Chats []WatchChatMessage `json:"chats" jsonschema:"maxItems=10"`
}

// WatchChatMessage is one text for one private chat.
type WatchChatMessage struct {
	Chat int64  `json:"chat" jsonschema:"minimum=1,maximum=9007199254740991"`
	Text string `json:"text" jsonschema:"maxLength=500"`
}

// WatchMessage is one message to one browser, encrypted to it (RFC 8291) and signed by the server (RFC 8292). The node makes
// the request from these fields and never sends a header that it was given.
type WatchMessage struct {
	Address string `json:"address"`
	Token   string `json:"token"`
	Key     string `json:"key"`
	Body    string `json:"body"`
	Topic   string `json:"topic"`
	TTL     int    `json:"ttl"`
}

// ServiceCheck is a port of the node behind which somebody expects a service. The answer goes to
// POST /v4/control/service-check.
type ServiceCheck struct {
	ID   string `json:"id"`
	Port uint16 `json:"port" jsonschema:"minimum=1,maximum=65535"`
}

// ServiceCheckResult says whether something takes connections there.
type ServiceCheckResult struct {
	ID      string `json:"id"`
	Answers bool   `json:"answers"`
}

// RotateKeyRequest replaces the key of the node its credential names. OldProof is made with the key in use over
// "rotate:<new key>", NewProof with the new key over "rotate:<old key>", both for the same Nonce.
type RotateKeyRequest struct {
	NodeID          string `json:"node_id"`
	NewPublicKeyHex string `json:"new_public_key_hex"`
	Nonce           string `json:"nonce"`
	OldProof        string `json:"old_proof"`
	NewProof        string `json:"new_proof"`
}

// RotateKeyResponse confirms that the new key is the node's key and the old one is refused from now on. The
// node's credential is revoked with it: it registers again with the new key.
type RotateKeyResponse struct {
	Rotated bool   `json:"rotated"`
	NodeID  string `json:"node_id"`
}

type DiscoverRequest struct {
	TargetCountry  string `json:"target_country,omitempty"`
	TargetASN      uint32 `json:"target_asn,omitempty"`
	IPClass        string `json:"ip_class,omitempty"`
	ExplicitHostID string `json:"explicit_host_id,omitempty"`
	Limit          int    `json:"limit,omitempty"`
}

type DiscoveredBridgeInfo struct {
	NodeID       string         `json:"node_id"`
	PublicKeyHex string         `json:"public_key_hex"`
	OverlayIPv4  string         `json:"overlay_ipv4"`
	Endpoints    []EndpointDesc `json:"endpoints"`
	Capability   CapabilityDesc `json:"capability"`
	Score        float64        `json:"score"`
}

type DiscoverResponse struct {
	Bridges []DiscoveredBridgeInfo `json:"bridges"`
}

type CircuitRequest struct {
	TargetCountry string `json:"target_country"`
	HopCount      int    `json:"hop_count,omitempty"`
	NodeID        string `json:"node_id,omitempty"`
}

type HopInfo struct {
	HopIndex     int            `json:"hop_index"`
	NodeID       string         `json:"node_id"`
	PublicKeyHex string         `json:"public_key_hex"`
	Endpoints    []EndpointDesc `json:"endpoints"`
}

// CircuitDiversity states how independent a selected path actually is.
//
// A three-hop circuit whose hops share an operator or an autonomous system protects
// nothing against that party: they observe entry and exit and can correlate them. A
// self-hosted mesh has one operator by definition and onion routing still hides its
// traffic from network observers and from the destination -- so the path is built,
// and this says what it is. A caller must never believe it has anonymity it does not.
type CircuitDiversity struct {
	DistinctOperators bool   `json:"distinct_operators"`
	DistinctNetworks  bool   `json:"distinct_networks"`
	OperatorCount     int    `json:"operator_count"`
	NetworkCount      int    `json:"network_count"`
	Note              string `json:"note"`
}

type CircuitResponse struct {
	CircuitID       uint32           `json:"circuit_id"`
	Hops            []HopInfo        `json:"hops"`
	ExpiryTimestamp uint64           `json:"expiry_timestamp"`
	Diversity       CircuitDiversity `json:"diversity"`
}

type SyncRequest struct {
	NodeID       string `json:"node_id"`
	CurrentEpoch uint64 `json:"current_epoch"`
}

type SyncResponse struct {
	NewEpoch uint64       `json:"new_epoch"`
	Relays   []*RelayDesc `json:"relays"`
}

type ACLSyncRequest struct {
	NodeID      string `json:"node_id"`
	PolicyEpoch uint64 `json:"policy_epoch,omitempty"`
}

type ACLSyncResponse struct {
	NewPolicyEpoch uint64                  `json:"new_policy_epoch"`
	Policy         *acl.CompiledPeerPolicy `json:"policy" jsonschema:"nullable"`
}

type RouteSyncRequest struct {
	NodeID     string `json:"node_id"`
	RouteEpoch uint64 `json:"route_epoch,omitempty"`
}

type RouteSyncResponse struct {
	NewRouteEpoch uint64                 `json:"new_route_epoch"`
	Routes        []*routes.NetworkRoute `json:"routes"`
}

// NetmapRequest asks for the document. Version is what the node currently holds, 0
// when it holds none.
type NetmapRequest struct {
	NodeID  string `json:"node_id"`
	Version uint64 `json:"version,omitempty"`
}

// AwgConfig is an organisation's AmneziaWG parameter set (ADR 0036), generated by the
// console and sent to the organisation's gateway only, in NetmapSelf.Awg. S1-S4 and H1-H4
// must equal the values in the profiles handed to the devices; Jc, Jmin and Jmax shape the
// junk a sender emits. H1-H4 are a single value ("1177943521") or an inclusive range
// ("1177943521-1177943999"), non-overlapping and above 4. The values are secrets of a kind:
// log none of them. Limits are in pkg/dataplane (AWGParams.Validate).
type AwgConfig struct {
	// ListenPort is the UDP port the gateway reported at registration (capability.awg_port);
	// the console copies it back so the profiles it writes name the same port.
	ListenPort uint16    `json:"listen_port"`
	Params     AwgParams `json:"params"`
}

// VlessConfig is an organisation's REALITY parameter set (ADR 0036), generated by the
// console and sent to the organisation's gateway only, in NetmapSelf.Vless. PrivateKey is a
// secret: log nothing of it. The gateway renders its Xray configuration from this and the
// devices' VlessUUID values.
type VlessConfig struct {
	// ListenPort is the public TCP port the gateway reported (capability.vless_port).
	ListenPort  uint16   `json:"listen_port"`
	Dest        string   `json:"dest"`         // REALITY fallback target, host:port
	ServerNames []string `json:"server_names"` // SNI values REALITY accepts
	PrivateKey  string   `json:"private_key"`  // 43 base64url characters
	ShortIDs    []string `json:"short_ids"`    // even-length hex, at most 16 characters
}

// AwgParams are the obfuscation values: jc, jmin, jmax and s1-s4 integers, h1-h4 "low-high"
// strings (four disjoint ranges inside 5..2147483647). A set with header_protection_key is
// AmneziaWG 3 (ADR 0063): 32 bytes in base64, with h1-h4 at WireGuard's own 1 to 4, and
// content_padding a range of bytes. The console sends one only to a gateway that reports
// "awg-v3"; an older gateway would not know the key and no device could connect.
type AwgParams struct {
	Jc   int    `json:"jc"`
	Jmin int    `json:"jmin"`
	Jmax int    `json:"jmax"`
	S1   int    `json:"s1"`
	S2   int    `json:"s2"`
	S3   int    `json:"s3"`
	S4   int    `json:"s4"`
	H1   string `json:"h1"`
	H2   string `json:"h2"`
	H3   string `json:"h3"`
	H4   string `json:"h4"`

	HeaderProtectionKey string `json:"header_protection_key,omitempty"`
	ContentPadding      string `json:"content_padding,omitempty"`
}

// DNSConfig carries MagicDNS configuration in the Netmap.
type DNSConfig struct {
	MagicDNS      bool     `json:"magic_dns"`
	SearchDomains []string `json:"search_domains,omitempty"`
	Nameservers   []string `json:"nameservers,omitempty"`
	// Services are the names of what runs in the mesh (ADR 0062), of those this node or a device it serves may open.
	Services []ServiceName `json:"services,omitempty"`
	// SignedPages is this node's own finding, from the owner's list: the full names that lead to one address and otherwise
	// nowhere, whoever else is called the same.
	SignedPages map[string]string `json:"-"`
}

// ServiceName is one service: its full name and where it answers. Who may open that port may learn the name.
type ServiceName struct {
	Name     string `json:"name"`
	Address  string `json:"address"`
	Protocol string `json:"protocol"`
	Port     uint16 `json:"port"`
	// At and AtPort are an address of the service's own and the port people use there (ADR 0065), which stand for the two
	// above. Empty while a device that has to know it does not.
	At     string `json:"at,omitempty"`
	AtPort uint16 `json:"at_port,omitempty"`
	// Page is the id of a web page that the device opens over https (ADR 0064): its door answers at At, not the program.
	Page string `json:"page,omitempty"`
	// Home is the address and port of a thing in its home network, when phones may use those away from home too (ADR 0067).
	Home string `json:"home,omitempty"`
}

// DoorPage is a web page the door of a node opens (ADR 0064), and where its program is.
type DoorPage struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Scheme is http or https, Address an address and a port that the node reaches.
	Scheme  string `json:"scheme"`
	Address string `json:"address"`
	// Keys are the public keys the program may show over https, as SHA-256 in hexadecimal.
	Keys []string `json:"keys,omitempty" jsonschema:"maxItems=2"`
	// OtherOrigins lets pages of other names send changes to this one.
	OtherOrigins bool `json:"other_origins,omitempty"`
	// Unsigned is this node's own finding: the owner's list does not have the page as it is here.
	Unsigned bool `json:"-"`
}

// DoorPageState is what the door of a node says of one of its pages: "answers", "no_answer", "other_key", "refused",
// "no_certificate", "unsigned", or "door_closed" when the door itself is not there. Key is the one a program shows that nobody
// accepted yet.
type DoorPageState struct {
	ID    string `json:"id" jsonschema:"maxLength=64"`
	State string `json:"state" jsonschema:"maxLength=32,pattern=^[a-z_]+$"`
	Key   string `json:"key,omitempty" jsonschema:"maxLength=64,pattern=^([0-9a-f]{64})?$"`
}

// DoorRequest is the public half of the key a door made, and its signature over the certification request that the control
// plane writes for it: both in base64 (ADR 0066). The key never leaves the door.
type DoorRequest struct {
	PublicKey string `json:"public_key" jsonschema:"maxLength=200,pattern=^[A-Za-z0-9+/]+=*$"`
	Signature string `json:"signature" jsonschema:"maxLength=200,pattern=^[A-Za-z0-9+/]+=*$"`
	// InUse is the SHA-256 of the certificate the door uses now.
	InUse string `json:"in_use,omitempty" jsonschema:"maxLength=64,pattern=^([0-9a-f]{64})?$"`
}

// DoorCertificate is the name the door should have a certificate for, and the newest one there is.
type DoorCertificate struct {
	Name  string `json:"name"`
	Chain string `json:"chain,omitempty" jsonschema:"maxLength=65536"`
}

// EntrancePage is a page that visitors from the internet may ask for at an entrance (ADR 0092), and the address of the
// service it has in the mesh.
type EntrancePage struct {
	Name    string `json:"name"`
	Address string `json:"address"`
	Port    uint16 `json:"port"`
}

// DoorLink lets whoever has its secret open one page through an entrance until EndsAt (RFC 3339). ServiceID and Name are
// those of the DoorPage. The control plane has the SHA-256 of the secret, never the secret.
type DoorLink struct {
	ID           string `json:"id"`
	ServiceID    string `json:"service_id"`
	Name         string `json:"name"`
	SecretSHA256 string `json:"secret_sha256"`
	EndsAt       string `json:"ends_at"`
}

// LinkUse is when a link was last used, in RFC 3339 and UTC and rounded down to the minute.
type LinkUse struct {
	ID string `json:"id" jsonschema:"minLength=1,maxLength=64"`
	At string `json:"at" jsonschema:"maxLength=20,pattern=^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00Z$"`
}

// NetmapSelf is how this node is addressed inside the overlay.
type NetmapSelf struct {
	OverlayIPv4 string `json:"overlay_ipv4"`
	OverlayIPv6 string `json:"overlay_ipv6"`

	// MTU is a configured constant, not a discovered one. A path that cannot carry
	// it will black-hole large packets; there is no MTU discovery yet.
	MTU int `json:"mtu"`

	// ListenPort is the UDP port every node in the deployment binds for WireGuard.
	ListenPort uint16 `json:"listen_port"`

	// Transport is the active transport protocol: "wireguard" or "amneziawg".
	Transport string `json:"transport,omitempty"`

	// Awg is the organisation's AmneziaWG parameter set (ADR 0036). It is sent to the
	// organisation's gateway only; absent, the gateway runs no AmneziaWG device.
	Awg *AwgConfig `json:"awg,omitempty"`

	// Vless is the organisation's REALITY parameter set (ADR 0036), sent to the
	// organisation's gateway only; absent, the gateway runs no VLESS terminator.
	Vless *VlessConfig `json:"vless,omitempty"`

	// DaitaMode communicates the active DAITA anti-AI traffic shaping mode ("off", "balanced", "paranoid").
	DaitaMode string `json:"daita_mode,omitempty"`

	// DecoyPorts are TCP ports of this node that nobody has a reason to use (ADR 0055). Sent only to a node that
	// reported decoy-v1.
	DecoyPorts []uint16 `json:"decoy_ports,omitempty" jsonschema:"maxItems=16"`

	// SharedScreen is set when the console names a remote desktop in the browser on this node (ADR 0057).
	SharedScreen *SharedScreen `json:"shared_screen,omitempty"`

	// LANShares are the things of this node's own network it opens a port for (ADR 0058). Sent only to a node that
	// reported lan-share-v1.
	LANShares []LANShare `json:"lan_shares,omitempty" jsonschema:"maxItems=64"`

	// LANNetworks are the home networks this node carries whole, and LANAccess those behind other nodes it may use
	// itself (ADR 0061). Only a node that reported lan-network-v1 and offers the network is sent LANNetworks; an older
	// one passes over LANAccess.
	LANNetworks []LANNetwork `json:"lan_networks,omitempty"`
	LANAccess   []LANAccess  `json:"lan_access,omitempty"`

	// DoorPages are the web pages the door on this node opens over https (ADR 0064). Sent only to a node that reported
	// https-door-v1.
	DoorPages []DoorPage `json:"door_pages,omitempty"`
	// DoorCertificate is set while the control plane gets the certificate of the door (ADR 0066).
	DoorCertificate *DoorCertificate `json:"door_certificate,omitempty"`

	// EntrancePages are the pages this node passes visitors from the internet on to (ADR 0092). Sent only to the node
	// chosen as the entrance, which reported web-entrance-v1.
	EntrancePages []EntrancePage `json:"entrance_pages,omitempty" jsonschema:"maxItems=256"`
	// DoorEntrances are the addresses in the mesh from which nobody opens a page here without a link, and DoorLinks the
	// links there are. Sent only to a node that reported door-links-v1.
	DoorEntrances []string   `json:"door_entrances,omitempty"`
	DoorLinks     []DoorLink `json:"door_links,omitempty" jsonschema:"maxItems=256"`

	// NameFilter is what this node filters the names outside the mesh with, for those who resolve here (ADR 0072). Sent
	// only to a node that reported name-filter-v1; absent, it filters nothing.
	NameFilter *NameFilter `json:"name_filter,omitempty"`

	// SplitDNS are the names that a resolver in the home of this node answers, for those who resolve here (ADR 0105). Sent
	// only to a node that reported split-dns-v1.
	SplitDNS *SplitDNS `json:"split_dns,omitempty"`

	// RouterPort says that an administrator wants this node to ask its home router to let packets for the WireGuard port
	// in (ADR 0083). Sent only to a node that reported router-port-v1.
	RouterPort bool `json:"router_port,omitempty"`

	// DNSName is the primary in-mesh FQDN of this node (e.g. "laptop.corp.neronet").
	DNSName string `json:"dns_name,omitempty"`

	// Name is the short human-readable name of this node.
	Name string `json:"name,omitempty"`
}

// NameFilter is one of two things: lists of names that are not answered, or the resolver of a filter that the home has.
type NameFilter struct {
	// Lists are the SHA-256 of the texts to fetch from the control plane, in hexadecimal.
	Lists []string `json:"lists,omitempty" jsonschema:"maxItems=8"`
	// Allowed are names that are answered whatever the lists say, with everything below them.
	Allowed []string `json:"allowed,omitempty" jsonschema:"maxItems=1000"`
	// Resolver is an address of the home network and a port. With it there are no lists.
	Resolver string `json:"resolver,omitempty"`
}

// NameFilterState is what became of a NameFilter: "on", "loading" before the first list is there, "old" when a newer list
// could not be fetched and the one before still holds, "failed" when there is none, "silent" when the resolver of the home
// does not answer and the usual one does instead, "refused" when the resolver is no address of a home network.
type NameFilterState struct {
	State string `json:"state" jsonschema:"enum=on,enum=loading,enum=old,enum=failed,enum=silent,enum=refused"`
	// Entries is how many names the lists hold.
	Entries int `json:"entries,omitempty" jsonschema:"minimum=0,maximum=3000000"`
}

// SplitDNS says which names go to a resolver of the home, and to nobody else.
type SplitDNS struct {
	// Domains are endings of names: each holds for itself and for everything below it.
	Domains []string `json:"domains" jsonschema:"minItems=1,maxItems=16"`
	// Resolver is an address of the home network and a port.
	Resolver string `json:"resolver"`
}

// SplitDNSState is "loading" before the first answer, "on", "silent" when the resolver does not answer and these names
// have none, or "refused" when it is no address of a home network or an ending is none.
type SplitDNSState struct {
	State string `json:"state" jsonschema:"enum=on,enum=loading,enum=silent,enum=refused"`
}

// RouterPortState is what a node's home router answered: "asking" before the first answer, "open", "none" when no router
// answers, "refused", or "inside" when its address is not one at which others reach it, as behind a second router.
type RouterPortState struct {
	State string `json:"state" jsonschema:"enum=asking,enum=open,enum=none,enum=refused,enum=inside"`
	// Port is the open UDP port of the router.
	Port uint16 `json:"port,omitempty" jsonschema:"minimum=1,maximum=65535"`
	// With is how the router was asked, and Code its reason for a refusal, as the protocol numbers it.
	With string `json:"with,omitempty" jsonschema:"enum=NAT-PMP,enum=UPnP"`
	Code uint16 `json:"code,omitempty" jsonschema:"minimum=0,maximum=65535"`
}

// SharedScreen says who may ask to see and use the screen of a node. The person in front of it still decides.
type SharedScreen struct {
	// Name is the mesh name under which the console links to the screen, "" when it has none.
	Name   string        `json:"name,omitempty"`
	People []ScreenGuest `json:"people"`
	// Devices are those of these people.
	Devices []ScreenGuest `json:"devices"`
}

// ScreenGuest is an account or a device, and the name that the person in front of the screen reads.
type ScreenGuest struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Until is when this ends, as acl.CompiledFilterRule.Until.
	Until string `json:"until,omitempty" jsonschema:"format=date-time"`
}

// ConnectionOrigin is the scope a connection order was set at (ADR 0037): "default",
// "organization", "line", "device" or "person"; a line and a device carry their id, a line its name.
type ConnectionOrigin struct {
	Scope string `json:"scope"`
	ID    string `json:"id,omitempty"`
	Name  string `json:"name,omitempty"`
}

// NetmapIdentity is one device this node may hear from and the person it stands for.
type NetmapIdentity struct {
	NodeID       string   `json:"node_id"`
	PublicKeyHex string   `json:"public_key_hex"`
	Addresses    []string `json:"addresses"`

	// Via is the gateway a profile device's packets arrive through; the gateway is then what vouches for the address.
	Via string `json:"via,omitempty"`

	// Forwards marks a device that also carries other machines' traffic: an exit, a gateway or a subnet router.
	Forwards bool `json:"forwards,omitempty"`

	// PersonID is the account the device stands for, and PersonSource how that is known: "signed-in",
	// "assigned" by an administrator, or "declared" by themselves.
	// Both absent means nobody: a server, a shared device, or one that no administrator has assigned yet.
	PersonID     string `json:"person_id,omitempty"`
	PersonSource string `json:"person_source,omitempty"`
}

// NetmapPeer is one node this node may talk to.
type NetmapPeer struct {
	NodeID string `json:"node_id"`

	// PublicKeyHex is the peer's X25519 identity key, which is also its WireGuard
	// key. There is no second key hierarchy.
	PublicKeyHex string `json:"public_key_hex"`

	// AllowedIPs are the prefixes this peer may use as a source address and that are
	// routed to it: its overlay /32 and /128, plus any subnet the policy lets this
	// node reach through it.
	AllowedIPs []string `json:"allowed_ips"`

	// Endpoints are candidate "ip:port" addresses, IPv6 bracketed. Empty means the
	// peer is only reachable once it has spoken first.
	Endpoints []string `json:"endpoints"`

	// DERPRegion is a pointer so null is allowed when unmeasured.
	DERPRegion *string `json:"derp_region" jsonschema:"nullable"`

	KeepaliveSeconds uint16 `json:"keepalive_seconds"`

	// Transport is the transport protocol to communicate with this peer.
	Transport string `json:"transport,omitempty"`

	// AccessMethod is the way a profile device connects to its gateway (ADR 0036):
	// "wireguard" (also when empty) or "amneziawg". Only "amneziawg" changes anything: the
	// gateway puts the device on its AmneziaWG device, if it runs one, and otherwise
	// carries it on neither.
	AccessMethod string `json:"access_method,omitempty"`

	// ConnectionOrder is the effective order of access methods for a profile device
	// (ADR 0037), already filtered to what the serving gateway runs. The console resolves it
	// per scope; an agent that does not walk an order ignores it.
	ConnectionOrder []string `json:"connection_order,omitempty"`

	// ConnectionOrigin names the scope the order came from, for display.
	ConnectionOrigin *ConnectionOrigin `json:"connection_origin,omitempty"`

	// VlessUUID is the VLESS user id of a profile device whose access method is
	// "vless-reality". Only the gateway receives it. Such a device has no WireGuard
	// session: the gateway serves it as a virtual device (pkg/dataplane/virtdev.go).
	VlessUUID string `json:"vless_uuid,omitempty" jsonschema:"pattern=^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"`

	// DaitaMode communicates the peer's DAITA traffic shaping mode.
	DaitaMode string `json:"daita_mode,omitempty"`

	// DNSName is the peer's in-mesh FQDN.
	DNSName string `json:"dns_name,omitempty"`

	// Name is the peer's short name.
	Name              string      `json:"name,omitempty"`
	AllowedTransports []string    `json:"allowed_transports,omitempty"`
	RelayHomes        []RelayHome `json:"relay_homes,omitempty"`

	// Profile marks a profile device (ADR 0029): a standard WireGuard peer with a
	// static PSK, listed only in its organisation gateway's netmap. The gateway keeps
	// it out of the epoch PSK rotation and accepts it from any authenticated source.
	Profile bool `json:"profile,omitempty"`

	// EndsAt is when a pass ends (ADR 0090), RFC 3339 in UTC. From then on the gateway takes the peer for absent, also
	// when it cannot ask the control plane. Sent only to a gateway that reported pass-end-v1.
	EndsAt string `json:"ends_at,omitempty" jsonschema:"format=date-time"`

	// HybridHandshake says that this node and the peer both announced "hybrid-kex-v1", so
	// their handshakes combine X25519 with ML-KEM-768 (ADR 0050). A node that does not know
	// the field ignores it, which is why it is set only when both ends announced it.
	HybridHandshake bool `json:"hybrid_handshake,omitempty"`

	// PresharedKeyHex is a profile device's static PSK, 64 lowercase hex characters.
	// Only the gateway receives it.
	PresharedKeyHex string `json:"preshared_key_hex,omitempty" jsonschema:"pattern=^[0-9a-f]{64}$"`

	// ACL is a profile device's own compiled policy, sent to the gateway only. A stock
	// WireGuard client enforces nothing, so the gateway applies it on the forwarded
	// path: the device's outbound rules to what it sends, its inbound rules to what is
	// sent to it. A profile entry without one is forwarded nothing (default deny).
	ACL *acl.CompiledPeerPolicy `json:"acl,omitempty"`

	// Exit is a profile device's chosen exit (ADR 0032), sent to the gateway only. Absent
	// means the device has none, and its internet-bound packets are dropped.
	Exit *NetmapExit `json:"exit,omitempty"`

	// LANAccess are the home networks behind other nodes that a profile device may use (ADR 0061), sent to the
	// gateway only.
	LANAccess []LANAccess `json:"lan_access,omitempty"`
}

// NetmapExit says where a client's internet traffic leaves (ADR 0032).
type NetmapExit struct {
	// Via is "self" when the node reading the document is the exit, "mesh" when the
	// exit is the mesh node NodeID, which this node's peer set routes 0.0.0.0/0 to.
	Via    string `json:"via" jsonschema:"enum=self,enum=mesh"`
	NodeID string `json:"node_id"`

	// AllowLAN lets the client reach the exit's private networks (RFC 1918, ULA).
	// Loopback, link-local, the metadata address and multicast are never reachable.
	AllowLAN bool `json:"allow_lan,omitempty"`

	// InternetRules are the client's ordered rules for internet destinations; the first
	// match decides and no match accepts.
	InternetRules []InternetRule `json:"internet_rules,omitempty"`
}

// InternetRule is one ACL rule whose destination is outside the overlay.
type InternetRule struct {
	CIDR      string `json:"cidr"`
	Protocol  string `json:"protocol"`
	PortStart uint16 `json:"port_start"`
	PortEnd   uint16 `json:"port_end"`
	Action    string `json:"action" jsonschema:"enum=ACCEPT,enum=DROP"`
}

// ExitClient is a client that leaves through the node reading the document, reached
// through another node (a profile device behind the gateway).
type ExitClient struct {
	NodeID        string         `json:"node_id"`
	AllowedIPs    []string       `json:"allowed_ips"`
	AllowLAN      bool           `json:"allow_lan,omitempty"`
	InternetRules []InternetRule `json:"internet_rules,omitempty"`
}

// NetmapResponse is the document. When Unchanged is true the node already holds this
// version and every other field is absent.
type NetmapResponse struct {
	Version   uint64 `json:"version"`
	Unchanged bool   `json:"unchanged"`

	Self        NetmapSelf              `json:"self,omitempty"`
	Peers       []NetmapPeer            `json:"peers,omitempty"`
	ACL         *acl.CompiledPeerPolicy `json:"acl,omitempty"`
	Routes      []*routes.NetworkRoute  `json:"routes,omitempty"`
	RevokedKeys []string                `json:"revoked_keys,omitempty"`

	// DNS carries MagicDNS configuration and search domains.
	DNS *DNSConfig `json:"dns,omitempty"`

	// ExitClients are the clients this node is the exit for, when it is a mesh exit
	// (ADR 0032). The gateway's own clients travel in their peer entries instead.
	ExitClients []ExitClient `json:"exit_clients,omitempty"`

	// UseExit is the node id of the mesh exit this node sends all its internet traffic through, for an app
	// device that chose one (ADR 0032 addendum). The exit is also in Peers, holding the default route.
	UseExit string `json:"use_exit,omitempty"`

	// Identities says whose device each overlay address is, for the services on this node that ask it
	// (pkg/meshnode/whois.go). It covers the addresses the peers above may send from, their own and those of the
	// profile devices behind a gateway. Absent from an older control plane.
	Identities []NetmapIdentity `json:"identities,omitempty"`

	// GeneratedAtUnix is the control plane's clock when the document was built. The
	// node measures staleness against it.
	GeneratedAtUnix int64 `json:"generated_at_unix,omitempty"`

	// MaxStalenessSeconds is how long the node may keep running on this document
	// with the control plane unreachable. Past it the node removes every peer.
	MaxStalenessSeconds int64 `json:"max_staleness_seconds,omitempty"`

	// Versioned policy distinguishes an empty deny-all set from a legacy UDP-only
	// document. Relay candidates come only from installation configuration.
	TransportPolicyVersion string           `json:"transport_policy_version,omitempty"`
	AllowedTransports      []string         `json:"allowed_transports,omitempty"`
	RelayCandidates        []RelayCandidate `json:"relay_candidates,omitempty"`

	// MembershipList is the owner's signed list of devices (ADR 0047), byte for byte as it was uploaded, for a node
	// that announces MembershipCapability. The control plane stores it and cannot make one.
	MembershipList string `json:"membership_list,omitempty"`

	// StandIn is the server that may stand in while this one is dark, for a node that announces standin.Capability.
	StandIn *StandIn `json:"stand_in,omitempty"`
	// StandInOver is there while the mode is off, for what an earlier stand-in took away.
	StandInOver *StandInOver `json:"stand_in_over,omitempty"`
}

// StandInOver says what is over of it. The fields are those of StandIn.
type StandInOver struct {
	Retired    []string       `json:"retired"`
	Lifted     []StandInEntry `json:"lifted"`
	BackupDays int            `json:"backup_days" jsonschema:"minimum=0"`
}

// StandIn is what a node has to know beforehand of the server that may stand in, and of the judge that lets it. The keys
// are Ed25519, in lower-case hexadecimal.
type StandIn struct {
	URL       string `json:"url"`
	ServerKey string `json:"server_key" jsonschema:"pattern=^[0-9a-f]{64}$"`
	JudgeKey  string `json:"judge_key" jsonschema:"pattern=^[0-9a-f]{64}$"`
	HomeKey   string `json:"home_key" jsonschema:"pattern=^[0-9a-f]{64}$"`
	// Credential counts at the stand-in alone. The node never shows it the one this server gave.
	Credential string `json:"credential" jsonschema:"pattern=^nso1_[0-9a-f]{64}$"`
	// Grant is the newest one the judge gave this server.
	Grant *standin.Envelope `json:"grant,omitempty" jsonschema:"nullable"`
	// Read is how far this server has read the list of what the stand-in took away.
	Read *StandInRead `json:"read,omitempty" jsonschema:"nullable"`
	// Lifted are entries, of any list that was read, that somebody has lifted here.
	Lifted []StandInEntry `json:"lifted,omitempty"`
	// Retired are the keys of stand-ins that an administrator replaced. What they closed and nobody read here is over.
	Retired []string `json:"retired,omitempty"`
	// BackupDays is how old the oldest backup is that this server could be loaded from.
	BackupDays int `json:"backup_days" jsonschema:"minimum=0"`
}

// StandInEntry names one entry of a list: its numbers begin again in each.
type StandInEntry struct {
	Number uint64 `json:"number"`
	N      uint64 `json:"n"`
}

// StandInRead names a list by the number of its grant, and the last entry read.
type StandInRead struct {
	Number uint64 `json:"number"`
	UpTo   uint64 `json:"up_to"`
}

// MembershipCapability is announced by a node that checks its peers against the owner's signed list.
const MembershipCapability = "signed-membership-v1"

// SignedPagesCapability is announced by one that also knows the pages on that list (ADR 0064). One that does not would
// refuse a list that has any, and every device with it.
const SignedPagesCapability = "signed-pages-v1"

// SignedHomesCapability is announced by one that also knows the home addresses on that list (ADR 0067). In v1 they had no
// port of the device; the two do not read each other's lists.
const SignedHomesCapability = "signed-home-addresses-v2"
