import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** The domains that a gateway or an exit asks of a DNS server in its own home (ADR 0105). */
export interface SplitDevice {
  id: string;
  name: string;
  online: boolean;
  /** Whether its NeroNet is new enough. */
  ready: boolean;
  /** None while it is off. */
  domains: string[];
  /** The address of the DNS server, with its port. */
  resolver: string | null;
  /** A name that NeroNet needs and that one of the domains would take: that domain does not count. */
  in_use?: string | null;
  /** What the device last said; null until it does. */
  state: 'on' | 'loading' | 'silent' | 'refused' | null;
}

export interface SplitDnsData {
  devices: SplitDevice[];
}

const waits = (d: SplitDevice) => d.domains.length > 0 && (d.state === null || d.state === 'loading');

export function useSplitDns() {
  return useQuery({
    queryKey: queryKeys.splitDns,
    queryFn: ({ signal }) => apiRequest<SplitDnsData>('/split-dns', { signal }),
    refetchInterval: ({ state }) => (state.data?.devices.some(waits) ? 5_000 : 60_000)
  });
}

export function useChooseSplitDns(deviceId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { domains: string[]; resolver?: string }) =>
      apiRequest<SplitDnsData>(`/split-dns/devices/${encodeURIComponent(deviceId)}`, { method: 'PUT', body }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.splitDns, data);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    }
  });
}
