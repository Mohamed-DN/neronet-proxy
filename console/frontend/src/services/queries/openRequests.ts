import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';
import { useServiceMutation } from './services';

const PATH = '/services/open-requests';
const REFRESH_MS = 30_000;

/** What somebody asked for in their own words (ADR 0053). The server never says whether the network has it. */
export interface MyOpenRequest {
  id: string;
  wanted: string;
  status: 'pending' | 'denied';
}

export interface OpenRequest {
  id: string;
  user_id: string;
  username: string;
  wanted: string;
  reason: string;
  created_at: string;
}

/** Somebody before they are given anything: their role, their devices, and those they added that count as nobody's. */
export interface PersonBefore {
  person: { id: string; name: string; role: string };
  devices: { id: string; name: string; connected: boolean; held?: 'waiting' | 'isolated' }[];
  nobodys: { id: string; name: string }[];
  /** The groups of services that they, or a device of theirs, belong to. */
  groups: string[];
}

export function useMyOpenRequest(enabled: boolean): UseQueryResult<MyOpenRequest | null, Error> {
  return useQuery({
    queryKey: [...queryKeys.servicesMine, 'open-request'],
    enabled,
    queryFn: async ({ signal }) =>
      (await apiRequest<{ request?: MyOpenRequest | null } | null>(`${PATH}/mine`, { signal }))?.request ?? null,
    refetchInterval: REFRESH_MS
  });
}

/** `poll` is off for who only counts what waits. */
export function useOpenRequests(enabled = true, poll = true): UseQueryResult<OpenRequest[], Error> {
  return useQuery({
    queryKey: [...queryKeys.services, 'open-requests'],
    enabled,
    queryFn: async ({ signal }) =>
      (await apiRequest<{ requests?: OpenRequest[] } | null>(PATH, { signal }))?.requests ?? [],
    staleTime: 10_000,
    refetchInterval: poll && REFRESH_MS
  });
}

export function usePersonBefore(person: string): UseQueryResult<PersonBefore, Error> {
  return useQuery({
    queryKey: [...queryKeys.services, 'person', person],
    queryFn: ({ signal }) => apiRequest<PersonBefore>(`/services/people/${encodeURIComponent(person)}`, { signal }),
    refetchInterval: REFRESH_MS
  });
}

export const useAskOpen = () =>
  useServiceMutation((body: { wanted: string; reason: string }) => apiRequest(PATH, { method: 'POST', body }));

export const useTakeBackOpen = () => useServiceMutation(() => apiRequest(`${PATH}/mine`, { method: 'DELETE' }));

export const useDenyOpen = () =>
  useServiceMutation((id: string) => apiRequest(`${PATH}/${encodeURIComponent(id)}/deny`, { method: 'POST' }));

/** Names the person of a device, without which nothing given to them opens on it. */
export const useAssignDevice = () =>
  useServiceMutation(({ device, person }: { device: string; person: string }) =>
    apiRequest(`/nodes/${encodeURIComponent(device)}/person`, { method: 'PUT', body: { user_id: person } })
  );
