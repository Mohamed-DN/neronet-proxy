/**
 * The shapes the control plane returns, as far as the shell and pages read them.
 * Conforms to OpenAPI 3.1.0 specification in api/openapi.yaml (WP-403).
 */

import type { AccessMethod } from '../devices/wgConfig';

export interface PostureChecks {
  os_name?: string | null;
  os_version?: string | null;
  client_version?: string | null;
  disk_encrypted?: boolean | null;
  firewall_active?: boolean | null;
  is_rootless?: boolean | null;
  measured_at?: string | null;
}

/** Why a device that joined is not let in yet, or no longer (ADR 0045). */
export type AdmissionHold = 'pending_approval' | 'key_expired' | 'rejected';

export interface MeshNode {
  id: string;
  name?: string;
  hostname?: string;
  user_id?: string;
  role?: string;
  /** null when nobody stated it: the location is unknown, never a default (ADR 0042). */
  country_code?: string | null;
  /** Who stated it: an administrator ('declared') or the device's operator ('agent'). */
  location_source?: 'declared' | 'agent' | null;
  city?: string;
  overlay_ipv4?: string | null;
  overlay_ipv6?: string | null;
  /** The mesh name other devices reach this one by, for example phone-2.example.com (ADR 0034). */
  dns_name?: string | null;
  public_key?: string;
  is_quarantined?: boolean | number;
  is_healthy?: boolean | number;
  quarantine_reason?: string | null;
  /** Null once admitted; absent from a control plane that has no admission. */
  admission_hold?: AdmissionHold | null;
  key_expires_at?: string | null;
  /** Set for the pass of a visitor, which ends by itself (ADR 0090). */
  pass_ends_at?: string | null;
  /** True when being heard from moves the expiry forward. */
  key_auto_renew?: boolean;
  key_lifetime_days?: number | null;
  /** ADR 0046; absent from an older control plane. */
  key_rotated_at?: string | null;
  key_rotation_requested?: boolean;
  key_rotation_supported?: boolean;
  /** Eight groups of four hex digits; the device prints the same text when it starts. */
  key_fingerprint?: string | null;
  /** null when the node has never been scored. */
  risk_score?: number | null;
  /** null when the node has never been heard from. */
  last_heartbeat?: string | null;
  last_seen?: string | null;
  compartment_id?: string | null;
  posture_status?: 'verified_compliant' | 'unverified' | 'non_compliant' | string | null;
  posture_checks?: PostureChecks | null;
  /** The heartbeat's round trip to the console: the link with the console, not the device's response time. */
  latency_ms?: number | null;
  console_link_ms?: number | null;
  /** A ping from the serving gateway: null with a time means it got no reply; both null, never pinged. */
  rtt_ms?: number | null;
  rtt_measured_at?: string | null;
  rtt_method?: 'icmp' | null;
  /** An app device's own connection method and exit state; see ClientTransport. */
  client_transport?: ClientTransport | null;
  jitter_ms?: number | null;
  tx_bytes?: string | null;
  rx_bytes?: string | null;
  memory_runtime_sys_bytes?: string | null;
  cpu_usage_pct?: number | null;
  endpoints?: string[];
  /** 'profile' for a phone or computer that made its own keys; 'mesh' for an enrolled node. */
  /** The home networks whose printers, cameras and the like it can open for others (ADR 0058). */
  lan_networks?: string[];
  /** Whoever runs it agreed that a whole one of those networks may be opened (ADR 0061). */
  lan_whole?: boolean;
  /** It can wake a computer of those networks (ADR 0073). */
  /** Its tunnels can combine X25519 with ML-KEM (ADR 0050). */
  hybrid_handshake?: boolean;
  /** The port its home router opens for it (ADR 0083); null for a device that cannot ask. */
  router_port?: {
    on: boolean;
    state: 'asking' | 'open' | 'none' | 'refused' | 'inside' | null;
    port?: number;
    with?: string;
    code?: number;
  } | null;
  lan_wakes?: boolean;
  device_kind?: 'mesh' | 'profile';
  /** On the caller's own store-app devices: whether they said that nobody else uses it. Null when an administrator said who uses it. */
  only_me?: boolean | null;
  /** Who uses it, told to owners and administrators. Null: nobody was named. */
  person_user_id?: string | null;
  /** Also only on those: how it connects (ADR 0036) and the exit its traffic leaves through (ADR 0032). */
  access_method?: AccessMethod;
  exit_node_id?: string | null;
  /** The endpoint a profile device dials, set on the gateway node only. */
  profile_gateway_endpoint?: string | null;
  /** True on a node that serves WireGuard profile devices (an organisation may have several). */
  is_profile_gateway?: boolean;
  /** True on the gateway new WireGuard-app devices join by default. */
  is_default_profile_gateway?: boolean;
  /** The gateway a WireGuard-app device connects through; null on a mesh node. */
  gateway_node_id?: string | null;
  /**
   * A profile device's last WireGuard handshake, as its gateway reported it. Null when
   * no gateway has reported one, and always null on a mesh node (judged by its heartbeat).
   */
  last_handshake_at?: string | null;
  handshake_status?: 'connected' | 'not_connected' | 'not_measured' | null;
  last_seen_at?: string | null;
  [key: string]: unknown;
}

/**
 * What an app device says about its own connection, as the node reported it (ADR 0040 addendum). The device's
 * own word with the time it said it; null when nothing was reported lately, and always null for readers who are
 * not the device's owner or an administrator.
 */
export interface ClientTransport {
  method: 'udp' | 'relay';
  since: string | null;
  udp_failed_reason: 'no_handshake' | 'went_quiet' | 'not_allowed' | 'error' | null;
  exit_state: 'waiting' | 'active' | 'answering' | 'not_answering' | null;
  reported_at: string;
}

export interface TrafficCoverage {
  source: 'wireguard-device';
  status: 'measured' | 'partial' | 'stale' | 'unknown';
  total_nodes: number;
  measured_nodes: number;
  stale_nodes: number;
  unknown_nodes: number;
  unavailable_nodes: number;
  memory_measured_nodes: number;
  freshness_seconds: number;
}

export interface StatsOverview {
  active_nodes: number;
  total_nodes: number;
  quarantined_nodes: number;
  connected_users: number;
  active_users?: number;
  /** null until two samples exist: a rate cannot be derived from one. */
  total_bandwidth_rx_mb_s: number | null;
  total_bandwidth_tx_mb_s: number | null;
  total_bandwidth_bytes?: string | null;
  total_rx_bytes?: string | null;
  total_tx_bytes?: string | null;
  total_bandwidth_rx_bytes_s?: number | null;
  total_bandwidth_tx_bytes_s?: number | null;
  memory_runtime_sys_bytes?: string | null;
  traffic?: TrafficCoverage;
  /** Counted from what each node attested, not derived from liveness. */
  posture_verified_compliant_nodes?: number | null;
  posture_unverified_nodes?: number | null;
  posture_non_compliant_nodes?: number | null;
  network_health_score: number | null;
  liveness_window_seconds: number;
  [key: string]: unknown;
}

export interface Features {
  cloud_pc: boolean;
  nuke?: boolean;
  onion?: boolean;
  deniability?: boolean;
  [key: string]: boolean | undefined;
}

export interface Compartment {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  subnet_cidr: string;
  is_hidden: boolean;
  /** Display only. null or absent: the console picks one. */
  line_colour?: LineColour | null;
  /** Display only: the position in the list and on the map. */
  sort_order?: number;
  created_at?: string;
  updated_at?: string;
}

/** The six line tokens of the console design. */
export type LineColour = 'red' | 'green' | 'blue' | 'orange' | 'violet' | 'sky';

/** One side of a what-if: devices gained or lost, a count and up to 20 names. */
export interface ReachChange {
  count: number;
  names: string[];
}

/** What a move or split does to what one device can reach. */
export interface ReachPreviewNode {
  node_id: string;
  name: string;
  reach_before: number;
  reach_after: number;
  gains: ReachChange;
  losses: ReachChange;
}

/** The answer of preview-move and preview-split. Nothing is written. */
export interface ReachPreview {
  nodes: ReachPreviewNode[];
  /** Distinct device pairs that start (gains) or stop (losses) reaching each other. */
  summary: { nodes_moved: number; gains: number; losses: number };
  /** preview-move: ids that are not devices the caller can move. */
  ignored?: number;
  /** preview-split: peerings of the source the new line does not get. */
  peerings_not_inherited?: { count: number; peers: string[] };
}

export interface SplitCompartmentResult {
  compartment: Compartment;
  moved: string[];
  peerings_not_inherited: { count: number; peers: string[] };
}

export interface MergeCompartmentResult {
  compartment: Compartment;
  moved: string[];
  dropped_peerings: { count: number; peers: string[] };
}

/** A connection between two compartments. "allow" joins them both ways (ADR 0021). */
export interface CompartmentPeering {
  id: string;
  organization_id: string;
  src_compartment_id: string;
  dst_compartment_id: string;
  policy: 'allow' | 'deny';
  src_name?: string;
  dst_name?: string;
  created_at?: string;
}

export interface AclRule {
  id: string;
  /** Null for a rule of the whole platform. */
  organization_id?: string | null;
  priority?: number;
  source_cidr?: string;
  destination_cidr?: string;
  /** A group at that end instead of a range (ADR 0082), which then is missing. */
  source_group_id?: string | null;
  destination_group_id?: string | null;
  source_group?: { id: string; name: string };
  destination_group?: { id: string; name: string };
  src_cidr?: string;
  dst_cidr?: string;
  protocol?: 'ALL' | 'TCP' | 'UDP' | 'ICMP' | string;
  proto?: string;
  port_start?: number;
  port_end?: number;
  port?: number;
  action: 'ACCEPT' | 'DROP' | 'accept' | 'drop';
  description?: string;
  enabled?: boolean;
  created_at?: string;
  updated_at?: string;
}

/** One change to ask about: exactly one of the four. */
export type AclChange =
  | { create: Partial<AclRule>[] }
  | { update: Partial<AclRule> & { id: string } }
  | { remove: string }
  | { default_policy: 'open' | 'deny' };

/** Whether the devices of one person reach each other, and which of them (ADR 0088). */
export interface OwnDevicesChange {
  mode: 'off' | 'person' | 'admin';
  devices: string[];
  default_policy?: 'deny';
}

export interface AclPortRange {
  protocol: 'TCP' | 'UDP' | 'ICMP';
  start: number;
  end: number;
}

type AclReach = 'all' | 'some' | 'none';

/** One device that would reach another differently after the change. */
export interface AclImpactPair {
  source: { id: string; name: string; overlay_ipv4: string };
  destination: { id: string; name: string; overlay_ipv4: string };
  before: AclReach;
  after: AclReach;
  /** What stays open when only some of it does. */
  still_open: AclPortRange[];
  lost: AclPortRange[];
  gained: AclPortRange[];
}

export interface PersonRef {
  id: string;
  username: string;
}

/** GET /nodes/:id/person */
export interface DevicePerson {
  assigned: PersonRef | null;
  /** Whoever added the device said it themselves; no administrator has. */
  declared?: boolean;
  /** An administrator chose nobody, or whoever they chose is gone. Missing from an older server. */
  nobody?: boolean;
  signed_in: PersonRef[];
  /** Who counts for services on the network; null for nobody. */
  person_id: string | null;
  members: PersonRef[];
}

export type AclImpact =
  | { computed: false; reason: string; devices: number; every_organization?: boolean }
  | {
      computed: true;
      /** The rule reaches every organisation; the devices here are those of one. */
      every_organization?: boolean;
      devices: number;
      summary: {
        pairs: number;
        losing: number;
        gaining: number;
        unchanged: number;
        reachable_before: number;
        reachable_after: number;
      };
      changes: AclImpactPair[];
      truncated: boolean;
    };

export interface AclRulesResponse {
  rules: AclRule[];
  epoch: number;
  policy_is_open: boolean;
  count: number;
  /** Rules in force; the list also holds the ones switched off. Absent from an older server. */
  active_count?: number;
}

export interface CompiledPolicyRule {
  allowed_peer_vip: string;
  protocol: string;
  port_ranges: Array<{ start: number; end: number }>;
  action: string;
  is_directional: boolean;
  rule_id?: string;
}

export interface CompiledPolicy {
  node_id: string;
  overlay_ipv4: string;
  inbound_rules: CompiledPolicyRule[];
  outbound_rules: CompiledPolicyRule[];
  epoch: number;
  is_preview?: boolean;
}

/** A stored assertion every ACL save is checked against (ADR 0028). */
export interface AclPolicyTest {
  id: string;
  source_ip: string;
  destination_ip: string;
  protocol: 'TCP' | 'UDP' | 'ICMP' | 'ALL';
  port: number;
  expect: 'ACCEPT' | 'DROP';
  description?: string;
}

/** An assertion a save would break, as the server reports it with HTTP 409. */
export interface AclPolicyTestFailure {
  test_id: string | null;
  organization_id: string;
  description: string;
  source_ip: string;
  destination_ip: string;
  protocol: string;
  port: number;
  expect: 'ACCEPT' | 'DROP';
  got: 'ACCEPT' | 'DROP';
  reason: string;
}

export interface AclSimulationResult {
  verdict: 'ACCEPT' | 'DROP';
  matched_rule: AclRule | null;
  reason: string;
  packet: {
    source_ip: string;
    destination_ip: string;
    protocol: string;
    port: number;
  };
}

export interface AclDefaultPolicyResponse {
  organization_id: string;
  organization_name: string;
  default_policy: 'open' | 'deny';
  epoch?: number;
}

export interface AuditEvent {
  id?: string | number;
  /** Sent to the platform administrator only, like the fingerprints. */
  sequence_num?: number;
  prev_hash?: string;
  entry_hash?: string;
  chain_hash?: string;
  event_type: string;
  severity?: 'info' | 'warn' | 'critical' | 'error' | string;
  actor_username?: string;
  actor_user_id?: string;
  target_id?: string | null;
  target_type?: string | null;
  /** The name of what it is about; null when it has none, or when nothing wrote it down before it went. */
  target_name?: string | null;
  /** About something hidden from the reader: the server says nothing more of it. */
  hidden?: boolean;
  message: string;
  ip_address?: string;
  details?: Record<string, unknown>;
  organization_id?: string | null;
  canonical_version?: number;
  created_at: string;
}

export interface AuditVerificationResult {
  valid: boolean;
  integrity_profile?: 'canonical-v2' | 'canonical-v3' | 'legacy-partial' | 'empty';
  legacy_canonical_events?: number;
  canonical_v2_events?: number;
  canonical_v3_events?: number;
  organization_attributed_events?: number;
  unattributed_events?: number;
  highest_canonical_version?: number;
  prefix_events_verified?: number;
  events_count?: number;
  first_sequence?: number;
  last_sequence?: number;
  broken_at_sequence?: number | null;
  reason?: string | null;
  timestamp?: string;
}

export interface AuditCheckpoint {
  id: string;
  sequence_num: number;
  event_hash: string;
  signature: string;
  public_key?: string;
  created_at: string;
}

export interface SiemDestination {
  id: string;
  name: string;
  protocol: 'udp' | 'tcp' | 'tls' | string;
  endpoint: string;
  format: 'rfc5424' | 'cef' | 'leef' | 'json_nd' | string;
  enabled: boolean;
  created_at?: string;
}

export interface AuditLogsResponse {
  audit_logs: AuditEvent[];
  total: number;
}

export interface RecoveryProof {
  id: string;
  proof_type: string;
  status: 'VERIFIED_PASS' | 'VERIFIED_FAIL' | 'RUNNING';
  verified_at: string;
  source_database: string;
  target_database: string;
  tables_verified: Record<string, number>;
  audit_chain_status: {
    verified: boolean;
    eventsChecked: number;
  };
  total_records_verified: number;
  execution_duration_ms: number;
  integrity_hash: string;
  created_by_user_id?: string;
  error_message?: string | null;
}

export interface HaLeaderStatus {
  instanceId: string;
  isLeader: boolean;
  leadershipAcquiredAt: string | null;
  lastHeartbeatAt: string | null;
}

export interface NukeStatus {
  armed: boolean;
  legalHold: boolean;
  pendingApprovals: Array<{
    id: string;
    proposed_by: string;
    created_at: string;
  }>;
}

export interface AuthSession {
  token: string;
  refreshToken?: string;
  accessTier: 'standard' | 'root';
  user: {
    id: string;
    username: string;
    role: string;
    organization_id?: string;
  };
}

export interface TimeseriesPoint {
  timestamp: string;
  time: string;
  rx: number | null;
  tx: number | null;
  rx_bytes?: string | null;
  tx_bytes?: string | null;
  rx_bytes_per_second?: number | null;
  tx_bytes_per_second?: number | null;
  memory_runtime_sys_bytes?: string | null;
  traffic?: TrafficCoverage;
  active_nodes?: number;
  cpu_usage_pct?: number | null;
  memory_usage_mb?: number | null;
  memory_usage_pct?: number | null;
  health_score?: number | null;
  latency?: number | null;
}

export interface GeoMatrixEntry {
  /** null for the one group of devices whose country is unknown. */
  country: string | null;
  code: string | null;
  unknown?: boolean;
  nodes: number;
  live: number;
  relays: number;
  exits: number;
  avg_latency: number | null;
  status: 'Online' | 'Degraded' | 'Offline';
}

/** What a sample of the past says of a device (ADR 0094). `absent`: it had none, while others did. */
export type PastState = 'on' | 'off' | 'blocked' | 'unmeasured' | 'absent';

export interface TopologyNode {
  id: string;
  name: string;
  role: string;
  /** null when unknown. */
  country: string | null;
  overlay_ipv4: string | null;
  is_healthy: boolean;
  is_quarantined: boolean;
  latency_ms: number | null;
  rtt_ms?: number | null;
  rtt_measured_at?: string | null;
  client_transport?: ClientTransport | null;
  compartment_id: string | null;
  compartment_name: string;
  is_ghost_vault: boolean;
  device_kind?: 'mesh' | 'profile';
  is_profile_gateway?: boolean;
  last_seen_at?: string | null;
  handshake_status?: 'connected' | 'not_connected' | 'not_measured' | null;
  /** Set by the map while it shows a moment of the past: it is drawn instead of all the facts of today. */
  past_state?: PastState;
  [key: string]: unknown;
}

export interface TopologyLink {
  source: string;
  target: string;
  protocol?: string;
  mode?: 'direct' | 'derp' | 'openvpn' | 'onion';
  relay_id?: string | null;
  /** How the two devices reach each other now, as they report it; absent or null when neither said. */
  transport?: string | null;
  /** The relay that path goes through, when it is relayed. */
  transport_relay_id?: string | null;
  is_visible?: boolean;
  [key: string]: unknown;
}

export interface TopologyData {
  nodes: TopologyNode[];
  links: TopologyLink[];
  total_nodes: number;
  policy_is_open: boolean;
  mesh_scope: string;
}

export interface LegalHold {
  id: string;
  organization_id: string;
  reason: string;
  imposed_by_user_id: string;
  active: boolean;
  created_at: string;
  released_at?: string | null;
}

export interface DualAuthRequest {
  id: string;
  target_type: 'organization' | 'global';
  target_id: string;
  initiator_user_id: string;
  initiator_comment?: string | null;
  approver_user_id?: string | null;
  approver_comment?: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'cancelled' | 'expired';
  expires_at: string;
  created_at: string;
  executed_at?: string | null;
}

export interface NukeGovernanceOverview {
  armed: boolean;
  legal_hold_active: boolean;
  active_legal_holds: number;
  pending_authorizations: number;
  keys_status: 'active' | 'destroyed' | 'frozen';
  owner_dms_armed?: boolean;
}

export interface UserAccount {
  id: string;
  username: string;
  email: string;
  role: 'super-admin' | 'admin' | 'operator' | 'auditor' | 'user';
  status: 'active' | 'suspended' | 'pending';
  bypass_apps: string[];
  organization_id?: string;
  created_at: string;
  updated_at?: string;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  default_policy?: 'open' | 'deny';
  max_netmap_staleness_seconds?: number;
  profile?: 'standard' | 'regulated';
  /** ADR 0045; absent from an older control plane. */
  require_device_approval?: boolean;
  device_key_lifetime_days?: number | null;
  device_key_rotation_days?: number | null;
  /** ADR 0050: only tunnels that combine X25519 with ML-KEM, between devices with our own program. */
  require_hybrid?: boolean;
  /** The ending an administrator chose for the names (ADR 0062); null is <slug>.neronet. */
  search_domain?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface OrganizationModule {
  module_id: string;
  enabled: boolean;
}

/** Without default_policy: that one goes through /acl/default-policy, which checks it. */
export interface OrganizationSettingsUpdate {
  search_domain?: string | null;
  max_netmap_staleness_seconds?: number;
  require_device_approval?: boolean;
  device_key_lifetime_days?: number | null;
  device_key_rotation_days?: number | null;
  /** ADR 0050: only tunnels that combine X25519 with ML-KEM, between devices with our own program. */
  require_hybrid?: boolean;
  /** Said by somebody who has seen which devices that leaves out: `seen` of the list they saw. */
  leave_out?: string;
}

/** A device that cannot do the hybrid handshake; `phones` when phones with a store app go through it. */
export interface DeviceWithoutHybrid {
  name: string;
  phones: boolean;
}

export interface QrOnboardingData {
  config_text: string;
  qr_code_svg?: string;
  qr_code_data_url?: string;
  endpoint?: string;
  expires_at?: string;
}

export interface CreateUserPayload {
  username: string;
  password?: string;
  /** The caller's own, asked again before an administrator is created. */
  current_password?: string;
  email?: string;
  role: 'super-admin' | 'admin' | 'operator' | 'auditor' | 'user';
  organization_id?: string;
  bypass_apps?: string[];
}

export interface CreateOrgPayload {
  name: string;
  slug?: string;
  default_policy?: 'open' | 'deny';
  max_netmap_staleness_seconds?: number;
}
