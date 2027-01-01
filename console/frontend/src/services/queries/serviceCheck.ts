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
export type Trouble = ServiceCheck & { user_id?: string; username: string; told_at: string };

/** The same asked by an administrator about somebody else, with what the stops of the way need (ADR 0093). */
export type PersonsWay = ServiceCheck & {
  person: { id: string; name: string };
  devices: { id: string; name: string; connected: boolean; heard?: string; held?: 'isolated' | 'waiting' }[];
  /** The device the way starts from: the one that gets furthest. */
  via: string | null;
  access: { subject: 'user' | 'device' | 'group' | 'everyone'; id?: string; name?: string; follows?: string }[];
  /** Why it is closed although there is an access. A newer server may know more reasons. */
  reason?: string;
  rule?: { id: string; description: string | null };
  outdated?: string[];
  /** Rules close a part of a whole home network. */
  partly?: boolean;
  computer: Findings['computer'] & { id: string; beside?: boolean; wakes?: boolean };
};

const of = (service: string) => `/services/${encodeURIComponent(service)}`;

export function useServiceCheck<T extends ServiceCheck = ServiceCheck>(service: string, person?: string) {
  const begin = useMutation({
    mutationFn: () => apiRequest<T>(`${of(service)}/checks`, { method: 'POST', body: person && { person } })
  });
  const first = begin.data;
  // The computer is asked with its next word to the server, which comes every 15 seconds.
  const later = useQuery({
    queryKey: [...queryKeys.servicesMine, 'check', first?.id],
    enabled: first?.program === 'asked',
    queryFn: ({ signal }) => apiRequest<T>(`${of(service)}/checks/${encodeURIComponent(first?.id ?? '')}`, { signal }),
    refetchInterval: ({ state }) => (state.data && state.data.program !== 'asked' ? false : 1_000)
  });
  return { begin, found: later.data ?? first, error: begin.error ?? later.error };
}

export const useTellAboutService = (service: string) =>
  useMutation({
    mutationFn: (check: string) =>
      apiRequest(`${of(service)}/checks/${encodeURIComponent(check)}/tell`, { method: 'POST' })
  });

/** Wakes the thing beside the computer that did not answer. */
export const useWake = (service: string) =>
  useMutation({
    mutationFn: (check: string) =>
      apiRequest(`${of(service)}/checks/${encodeURIComponent(check)}/wake`, { method: 'POST' })
  });

export function useSettleTrouble() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ service, check }: { service: string; check: string }) =>
      apiRequest(`${of(service)}/troubles/${encodeURIComponent(check)}`, { method: 'DELETE' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.servicesAll })
  });
}
