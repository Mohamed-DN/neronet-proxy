import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** Why a service does not open (ADR 0079): four things that have to be so. */
export interface Findings {
  device: 'connected' | 'away' | 'unknown';
  allowed: boolean;
  computer: { name: string; on: boolean; since?: string; held?: boolean };
  /** `asked` while the computer is looking, `unknown` when it cannot say. */
  program: 'asked' | 'answers' | 'silent' | 'unknown';
}
export type ServiceCheck = Findings & { id: string };

/** Somebody could not open a service and sent what was found. */
export type Trouble = ServiceCheck & { username: string; told_at: string };

const of = (service: string) => `/services/${encodeURIComponent(service)}`;

export function useServiceCheck(service: string) {
  const begin = useMutation({
    mutationFn: () => apiRequest<ServiceCheck>(`${of(service)}/checks`, { method: 'POST' })
  });
  const first = begin.data;
  // The computer is asked with its next word to the server, which comes every 15 seconds.
  const later = useQuery({
    queryKey: [...queryKeys.servicesMine, 'check', first?.id],
    enabled: first?.program === 'asked',
    queryFn: ({ signal }) =>
      apiRequest<ServiceCheck>(`${of(service)}/checks/${encodeURIComponent(first?.id ?? '')}`, { signal }),
    refetchInterval: ({ state }) => (state.data && state.data.program !== 'asked' ? false : 1_000)
  });
  return { begin, found: later.data ?? first, error: begin.error ?? later.error };
}

export const useTellAboutService = (service: string) =>
  useMutation({
    mutationFn: (check: string) =>
      apiRequest(`${of(service)}/checks/${encodeURIComponent(check)}/tell`, { method: 'POST' })
  });

export function useSettleTrouble() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ service, check }: { service: string; check: string }) =>
      apiRequest(`${of(service)}/troubles/${encodeURIComponent(check)}`, { method: 'DELETE' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.servicesAll })
  });
}
