import { isProfileGateway, isReachable } from '../../../services/queries/nodes';
import type { MeshNode } from '../../../services/types';
import { holdOf } from '../../../services/admission';

/**
 * Why a device is or is not connected, from what the control plane knows. Each answer has
 * its own words and its own things to try; nothing here guesses beyond the reports.
 */
export type ConnectionReason =
  | 'connected'
  | 'blocked'
  /** Not let in: nobody approved it yet, its key expired, or it was refused (ADR 0045). */
  | 'pending_approval'
  | 'key_expired'
  | 'rejected'
  /** A WireGuard-app device whose gateway is itself unreachable: nothing to do on the device. */
  | 'gatewayDown'
  /** A WireGuard-app device with no gateway to connect through. */
  | 'noGateway'
  | 'appNever'
  | 'appStopped'
  | 'agentNever'
  | 'agentStopped';

/** How many things to try the texts hold for each reason (nodes.json, connection.try). */
export const STEPS: Record<ConnectionReason, number> = {
  connected: 0,
  blocked: 1,
  pending_approval: 0,
  key_expired: 0,
  rejected: 0,
  gatewayDown: 2,
  noGateway: 1,
  appNever: 3,
  appStopped: 3,
  agentNever: 3,
  agentStopped: 3
};

export function connectionReason(node: MeshNode, nodes: readonly MeshNode[], now = Date.now()): ConnectionReason {
  const hold = holdOf(node);
  if (hold) return hold;
  if (node.is_quarantined) return 'blocked';
  if (isReachable(node, now)) return 'connected';
  if (node.device_kind === 'profile') {
    const gateway = node.gateway_node_id
      ? nodes.find((n) => n.id === node.gateway_node_id)
      : nodes.find((n) => isProfileGateway(n));
    if (gateway && !isReachable(gateway, now)) return 'gatewayDown';
    // An empty list is one that has not loaded, not an organisation without a gateway.
    if (!gateway && nodes.length > 0) return 'noGateway';
    return node.last_handshake_at ? 'appStopped' : 'appNever';
  }
  return node.last_heartbeat ? 'agentStopped' : 'agentNever';
}

/** When the device was last heard from, by the clock that applies to its kind. */
export const lastContactOf = (node: MeshNode) =>
  (node.device_kind === 'profile' ? node.last_handshake_at : node.last_heartbeat) ?? null;
