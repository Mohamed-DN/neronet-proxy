import { holdOf } from '../../services/admission';
import { LIVENESS_WINDOW_MS, PROFILE_HANDSHAKE_WINDOW_MS } from '../../services/queries/nodes';
import type { MeshNode, PastState, TopologyLink, TopologyNode } from '../../services/types';

/*
 * What the network map knows of each device and of each pair: its kind, its state and
 * the group it belongs to. Pure functions of the inventory, tested without a browser.
 */

export type GroupBy = 'compartment' | 'country' | 'role' | 'none';

/** A device last heard from longer ago than this is shown as switched off: the limit the device list uses. */
export const offlineAfter = (node: TopologyNode) =>
  node.device_kind === 'profile' ? PROFILE_HANDSHAKE_WINDOW_MS : LIVENESS_WINDOW_MS;

/**
 * The map draws what the device list says. The map's own endpoint marks a device that waits for
 * approval as blocked and knows nothing of the hold, so a page that has both reads the list: a held
 * device is not in service, and it is not blocked either.
 */
export function withFleetFacts<T extends TopologyNode>(nodes: T[], fleet: readonly MeshNode[] | undefined): T[] {
  if (!fleet?.length) return nodes;
  const known = new Map(fleet.map((device) => [device.id, device]));
  return nodes.map((node) => {
    const device = known.get(node.id);
    if (!device) return node;
    if (holdOf(device)) return { ...node, is_quarantined: false, is_healthy: false, last_seen_at: null };
    // A server or computer that never reported in was created "healthy" and has not been in service yet.
    const neverSeen = device.device_kind !== 'profile' && !device.last_heartbeat && !node.last_seen_at;
    return neverSeen ? { ...node, is_healthy: false } : node;
  });
}

export function groupValue(node: TopologyNode, groupBy: GroupBy): { key: string; label: string } {
  if (groupBy === 'compartment') return { key: node.compartment_id || '__none__', label: node.compartment_name || '' };
  // Devices whose country nobody stated form one group; its label is worded by the page.
  if (groupBy === 'country')
    return { key: node.country?.toUpperCase() || '__unknown__', label: node.country?.toUpperCase() || '' };
  if (groupBy === 'role') return { key: node.role || '__none__', label: node.role || '' };
  return { key: '__all__', label: '' };
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// --- State ------------------------------------------------------------------

export type NodeKind = 'device' | 'profile' | 'gateway';
export type NodeState = 'online' | 'degraded' | 'offline' | 'quarantined' | 'unmeasured';
export type LinkState = 'direct' | 'relayed' | 'unmeasured' | 'offline' | 'quarantined' | 'blocked';

/** The station symbol that draws each state: a device that is switched off or unwell is interrupted. */
export const STATE_STATION: Record<NodeState, 'service' | 'interrupted' | 'blocked' | 'unmeasured'> = {
  online: 'service',
  degraded: 'interrupted',
  offline: 'interrupted',
  quarantined: 'blocked',
  unmeasured: 'unmeasured'
};

export const LINK_STATES: LinkState[] = ['unmeasured', 'direct', 'relayed', 'offline', 'quarantined', 'blocked'];

/**
 * Gateways, exits and relays carry other devices' traffic; a profile device is a
 * static WireGuard peer (wg-quick) that reaches the mesh through a gateway.
 */
export function nodeKind(node: TopologyNode): NodeKind {
  if (node.is_profile_gateway === true || node.role === 'EXIT_BRIDGE' || node.role === 'RELAY') return 'gateway';
  if (node.device_kind === 'profile') return 'profile';
  return 'device';
}

/** Milliseconds since the device was last heard from, or null when nothing reports it. */
export function lastSeenAge(node: TopologyNode, now: number): number | null {
  if (typeof node.last_seen_at !== 'string') return null;
  const at = Date.parse(node.last_seen_at);
  return Number.isNaN(at) ? null : Math.max(0, now - at);
}

const STATE_THEN: Record<PastState, NodeState> = {
  on: 'online',
  off: 'offline',
  blocked: 'quarantined',
  unmeasured: 'unmeasured',
  absent: 'unmeasured'
};

export function nodeState(node: TopologyNode, now: number): NodeState {
  if (node.past_state) return STATE_THEN[node.past_state];
  if (node.is_quarantined) return 'quarantined';
  const age = lastSeenAge(node, now);
  if (age !== null && age > offlineAfter(node)) return 'offline';
  // A static profile peer never reports in. Its stored health flag is the value it
  // was created with, so without a sighting its state is unknown.
  if (age === null && node.device_kind === 'profile') return 'unmeasured';
  if (!node.is_healthy) return 'degraded';
  return 'online';
}

/**
 * The state of one permitted pair. Only a measured `transport` says direct or
 * relayed; `mode` is a configured preference nothing in the data plane reads.
 */
export function linkState(
  link: TopologyLink,
  a: TopologyNode | undefined,
  b: TopologyNode | undefined,
  now: number
): LinkState {
  if (link.is_visible === false) return 'blocked';
  if (a?.is_quarantined || b?.is_quarantined) return 'quarantined';
  if ((a && nodeState(a, now) === 'offline') || (b && nodeState(b, now) === 'offline')) return 'offline';
  const transport = typeof link.transport === 'string' ? link.transport.toLowerCase() : '';
  if (transport === 'relayed' || transport === 'derp' || transport === 'relay') return 'relayed';
  if (transport === 'direct') return 'direct';
  return 'unmeasured';
}

/** Name before address before id; exact and prefix matches first. */
export function searchNodes(nodes: TopologyNode[], query: string, limit = 8): TopologyNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const rank = (node: TopologyNode): number => {
    const name = (node.name || '').toLowerCase();
    const ip = (node.overlay_ipv4 || '').toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.split(/[\s\-_.]+/).some((word) => word.startsWith(q))) return 2;
    if (name.includes(q)) return 3;
    if (ip.startsWith(q)) return 4;
    if (ip.includes(q) || node.id.toLowerCase().includes(q)) return 5;
    return -1;
  };
  return nodes
    .map((node) => ({ node, score: rank(node) }))
    .filter((entry) => entry.score >= 0)
    .sort(
      (a, b) =>
        a.score - b.score ||
        byCodePoint((a.node.name || '').toLowerCase(), (b.node.name || '').toLowerCase()) ||
        byCodePoint(a.node.id, b.node.id)
    )
    .slice(0, limit)
    .map((entry) => entry.node);
}
