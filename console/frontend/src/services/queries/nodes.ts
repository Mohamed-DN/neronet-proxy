import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiDelete, apiPost, apiPut, apiRequest } from '../apiClient';
import { holdOf, waitingDevices } from '../admission';
import type { DevicePerson, MeshNode } from '../types';
import { queryKeys } from './keys';
import { visibleInterval } from './polling';

/**
 * A node counts as reachable when the control plane heard from it inside the
 * liveness window, which is four of its fifteen-second heartbeat intervals.
 */
export const LIVENESS_WINDOW_MS = 60_000;

/**
 * A profile device (stock WireGuard app) never heartbeats; its gateway reports its last
 * handshake. WireGuard rekeys every two minutes and the keepalive is 25 s, so a connected
 * device handshakes at least every 2 min; one more minute of slack.
 */
export const PROFILE_HANDSHAKE_WINDOW_MS = 180_000;

export function isProfileGateway(node: MeshNode): boolean {
  return node.is_profile_gateway === true || Boolean(node.profile_gateway_endpoint);
}

export function isReachable(node: MeshNode, now = Date.now()): boolean {
  const profile = node.device_kind === 'profile';
  const seen = profile ? node.last_handshake_at : node.last_heartbeat;
  if (!seen) return false;
  const heard = new Date(seen).getTime();
  return Number.isFinite(heard) && now - heard < (profile ? PROFILE_HANDSHAKE_WINDOW_MS : LIVENESS_WINDOW_MS);
}

async function fetchNodes(signal: AbortSignal): Promise<MeshNode[]> {
  const body = await apiRequest<{ nodes?: MeshNode[] } | MeshNode[]>('/nodes', { signal });
  if (Array.isArray(body)) return body;
  return Array.isArray(body?.nodes) ? body.nodes : [];
}

/**
 * The fleet.
 *
 * Refetched on an interval as well as on live events, because reachability is
 * computed from `last_heartbeat` against the current clock: a list fetched once
 * and never refreshed ages out of the liveness window and reports the whole
 * fleet down without a single request failing.
 */
export function useNodes(options: { refetchIntervalMs?: number } = {}): UseQueryResult<MeshNode[], Error> {
  return useQuery({
    queryKey: queryKeys.nodes,
    queryFn: ({ signal }) => fetchNodes(signal),
    staleTime: 5_000,
    // A page that is waiting for one device to appear asks for a shorter interval. Otherwise
    // the list reads again every 10 s while the tab is visible, as a fallback to node:updated.
    refetchInterval: () => (options.refetchIntervalMs ? options.refetchIntervalMs : visibleInterval())
  });
}

export function useNode(id: string | undefined): UseQueryResult<MeshNode, Error> {
  return useQuery({
    queryKey: queryKeys.node(id ?? ''),
    enabled: Boolean(id),
    queryFn: async ({ signal }) => {
      const body = await apiRequest<{ node?: MeshNode }>(`/nodes/${encodeURIComponent(id as string)}`, { signal });
      if (!body?.node) throw new Error('The control plane returned no node for this identifier');
      return body.node;
    },
    staleTime: 5_000,
    refetchInterval: () => visibleInterval()
  });
}

export interface FleetCounts {
  total: number;
  reachable: number;
  /** Blocked by somebody, or by a failed check: a device waiting to be let in is not. */
  quarantined: number;
  waiting: number;
  highRisk: number;
}

/**
 * The four figures the sidebar shows.
 *
 * `highRisk` counts only nodes that carry a score. A node that was never scored
 * is not a low-risk node, and `(score || 0) > 75` quietly made it one.
 */
export function fleetCounts(nodes: MeshNode[] | undefined, now = Date.now()): FleetCounts {
  const list = nodes ?? [];
  return {
    total: list.length,
    // A device that is blocked or waits for approval still reports in, and reaches nobody.
    reachable: list.filter((n) => isReachable(n, now) && !n.is_quarantined).length,
    quarantined: list.filter((n) => Boolean(n.is_quarantined) && !holdOf(n)).length,
    waiting: waitingDevices(list).length,
    highRisk: list.filter((n) => typeof n.risk_score === 'number' && n.risk_score > 75).length
  };
}

/**
 * Quarantines a node, revoking its active WireGuard peer status across the mesh.
 */
export function useQuarantineNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason?: string }) => {
      return apiPost<{ success: boolean; result?: unknown }>(`/nodes/${encodeURIComponent(id)}/quarantine`, { reason });
    },
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
    }
  });
}

/**
 * Restores a quarantined node to active fleet status.
 */
export function useLiftQuarantineNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      return apiPost<{ success: boolean; result?: unknown }>(`/nodes/${encodeURIComponent(id)}/unquarantine`, {});
    },
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
    }
  });
}

/**
 * Cryptographically revokes a node's key permanently, deleting the node registration
 * and blacklisting its public key across all mesh peers.
 */
export function useRevokeNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason?: string }) => {
      return apiPost<{ success: boolean; message?: string }>(`/nodes/${encodeURIComponent(id)}/revoke`, { reason });
    },
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
    }
  });
}

/**
 * Removes one of the signed-in person's own devices. The control plane revokes
 * the key and deletes the registration, and allows it to the device's owner.
 */
export function useDeleteOwnDevice() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => apiDelete<unknown>(`/nodes/${encodeURIComponent(id)}`),
    onSuccess: (_, id) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
    }
  });
}

/** Lets a waiting device in, or refuses it. */
export function useDecideAdmission() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: 'approve' | 'reject' }) =>
      apiPost<{ node: MeshNode }>(`/nodes/${encodeURIComponent(id)}/${decision}`, {}),
    // Also after a refusal: somebody else may have decided, and the list is then out of date.
    onSettled: (_data, _error, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsOverview });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsTopology });
    }
  });
}

/** How long a device's key lasts without the device being heard from; null for no expiry. */
export function useSetKeyExpiry() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, lifetimeDays }: { id: string; lifetimeDays: number | null }) =>
      apiPut<{ node: MeshNode }>(
        `/nodes/${encodeURIComponent(id)}/key-expiry`,
        lifetimeDays === null ? { expires_at: null } : { lifetime_days: lifetimeDays }
      ),
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
    }
  });
}

export function useSetRouterPort() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, on }: { id: string; on: boolean }) =>
      apiPut<{ node: MeshNode }>(`/nodes/${encodeURIComponent(id)}/router-port`, { on }),
    // Waited for, so that the switch does not jump back before the new state is there.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.nodes })
  });
}

/** Asks a device for a new key. `signAgain` accepts that the owner has to sign the list of devices again. */
export function useRotateKey() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, signAgain = false }: { id: string; signAgain?: boolean }) =>
      apiPost<{ node: MeshNode }>(`/nodes/${encodeURIComponent(id)}/rotate-key`, signAgain ? { sign_again: true } : {}),
    // Waited for, so that the button does not come back before the device shows that it was asked.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.nodes })
  });
}

/** Gives a device another name. Its name in the network (dns_name) follows. */
export function useRenameNode() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) =>
      apiPut<{ node: MeshNode }>(`/nodes/${encodeURIComponent(id)}`, { name }),
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsTopology });
    }
  });
}

/**
 * States where a device is (ADR 0042). Administrators only; the control plane validates the
 * code and records who stated it. `null` marks the location as unknown again.
 */
export function useDeclareLocation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, countryCode }: { id: string; countryCode: string | null }) =>
      apiPut<{ node: MeshNode }>(`/nodes/${encodeURIComponent(id)}/location`, { country_code: countryCode }),
    onSuccess: (_, { id }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.node(id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.statsTopology });
    }
  });
}

/** Whose device it is, for services on the network. Owners and administrators only. */
export function useDevicePerson(id: string) {
  return useQuery({
    queryKey: queryKeys.nodePerson(id),
    queryFn: ({ signal }) => apiRequest<DevicePerson>(`/nodes/${encodeURIComponent(id)}/person`, { signal }),
    retry: false
  });
}

export function useSetDevicePerson(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (choice: { user_id: string | null; signed_in?: true }) =>
      apiPut(`/nodes/${encodeURIComponent(id)}/person`, choice),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.nodePerson(id) })
  });
}
