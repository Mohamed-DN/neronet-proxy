import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What a key may be made for. The server knows the same list (ADR 0084). */
export type Ability = 'devices' | 'services' | 'alerts' | 'wake' | 'tell';

export interface ConnectKey {
  id: string;
  name: string;
  can: Ability[];
  created_at: string;
  expires_at: string;
  /** A day without a time. */
  last_used_on: string | null;
  made_by: string | null;
  /** What it wakes, unless that is gone or not for this person to see. */
  wakes: string | null;
  /** The bot it sends through, with `tell`. */
  bot?: string | null;
  ended_at: string | null;
  ended_why: 'person' | 'maker' | 'restore' | 'time' | null;
}

export interface NewConnectKey {
  name: string;
  can: Ability[];
  days: number;
  wake_service_id?: string;
  bot_id?: string;
  current_password: string;
  totp_code?: string;
}

export function useConnectKeys(enabled: boolean): UseQueryResult<ConnectKey[], Error> {
  return useQuery({
    queryKey: queryKeys.connectKeys,
    enabled,
    queryFn: async ({ signal }) => (await apiRequest<{ keys: ConnectKey[] }>('/connect-keys', { signal })).keys
  });
}

function useKeyMutation<I, O>(request: (input: I) => Promise<O>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: queryKeys.connectKeys })
  });
}

/** Answers with the key itself, this one time. */
export const useMakeConnectKey = () =>
  useKeyMutation(
    async (body: NewConnectKey) =>
      (await apiRequest<{ key: { name: string; key: string } }>('/connect-keys', { method: 'POST', body })).key
  );

export const useEndConnectKey = () =>
  useKeyMutation((id: string) => apiRequest(`/connect-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }));
