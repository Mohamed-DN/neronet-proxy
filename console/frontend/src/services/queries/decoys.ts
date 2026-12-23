import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What a decoy looks like from outside. The server knows the same list and the port of each (ADR 0055). */
export const DECOY_KINDS = ['files', 'desktop', 'ssh', 'database', 'web', 'other'] as const;
export type DecoyKind = (typeof DECOY_KINDS)[number];

export interface Decoy {
  id: string;
  node_id: string;
  device_name: string;
  address: string;
  kind: DecoyKind;
  port: number;
  /** What the device last said: not a word yet, it holds the decoy, or a program of its own listens there. */
  state: 'waiting' | 'active' | 'in_use';
}

/** What one device did to one decoy, until somebody looked at it. */
export interface DecoyTouch {
  id: string;
  kind: DecoyKind;
  port: number;
  /** The device that holds the decoy. */
  device_name: string;
  /** Null for an address that is no device of the network. */
  source_node_id: string | null;
  source_name: string | null;
  source_address: string;
  /** The last of several addresses in one line, where no device is named. */
  last_address: string | null;
  source_blocked: boolean;
  person: string | null;
  opened: number;
  /** Of those, how often it then sent something. Zero is somebody who only looked. */
  spoke: number;
  first_at: string;
  last_at: string;
  reviewed_at: string | null;
}

export interface DecoyDevice {
  id: string;
  name: string;
}

export interface DecoysData {
  decoys: Decoy[];
  touches: DecoyTouch[];
  devices: Array<DecoyDevice & { can_hold: boolean }>;
  /** Devices that try every port on purpose, such as a network scanner. */
  expected: DecoyDevice[];
}

export function useDecoys(enabled = true): UseQueryResult<DecoysData, Error> {
  return useQuery({
    queryKey: queryKeys.decoys,
    enabled,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<Partial<DecoysData> | null>('/decoys', { signal });
      return {
        decoys: res?.decoys ?? [],
        touches: res?.touches ?? [],
        devices: res?.devices ?? [],
        expected: res?.expected ?? []
      };
    },
    staleTime: 10_000,
    refetchInterval: 30_000
  });
}

function useDecoyMutation<T>(request: (input: T) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.decoys })
  });
}

export const usePlaceDecoy = () =>
  useDecoyMutation((body: { node_id: string; kind: DecoyKind; port?: number }) =>
    apiRequest('/decoys', { method: 'POST', body })
  );

export const useRemoveDecoy = () =>
  useDecoyMutation((id: string) => apiRequest(`/decoys/${encodeURIComponent(id)}`, { method: 'DELETE' }));

export const useReviewTouch = () =>
  useDecoyMutation(({ id, expected }: { id: string; expected: boolean }) =>
    apiRequest(`/decoys/touches/${encodeURIComponent(id)}/review`, { method: 'POST', body: { expected } })
  );

export const useWatchAgain = () =>
  useDecoyMutation((device: string) =>
    apiRequest(`/decoys/expected/${encodeURIComponent(device)}`, { method: 'DELETE' })
  );
