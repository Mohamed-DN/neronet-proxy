import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult
} from '@tanstack/react-query';

import { membersKey } from './members';
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, type ApiError } from '../apiClient';

const BASE = '/shared-sign-in';

export interface SharedOffer {
  enabled: boolean;
  host?: string;
}

/** For the sign-in page, so it is asked without a session. A server that does not answer offers nothing. */
export function useSharedOffer(ask: boolean): UseQueryResult<SharedOffer, ApiError> {
  return useQuery({
    queryKey: ['shared-sign-in', 'offer'],
    enabled: ask,
    retry: false,
    queryFn: ({ signal }) => apiGet<SharedOffer>(BASE, { signal })
  });
}

/** `isNew`: they have said that they have no account here yet. */
export const startSharedSignIn = (fresh: boolean, isNew = false) =>
  apiPost<{ authUrl: string }>(`${BASE}/start`, { ...(fresh && { fresh }), ...(isNew && { is_new: true }) });

export interface SharedAccount {
  available: boolean;
  host: string | null;
  connected: boolean;
  connected_at: string | null;
  has_password: boolean;
  /** Besides NeroID: owners and administrators of the platform always may. */
  may_use_password: boolean;
  this_session_is_shared: boolean;
}

const ACCOUNT = ['shared-sign-in', 'account'] as const;

export function useSharedAccount(enabled = true): UseQueryResult<SharedAccount, ApiError> {
  return useQuery({
    queryKey: ACCOUNT,
    enabled,
    retry: false,
    queryFn: ({ signal }) => apiGet<SharedAccount>(`${BASE}/account`, { signal })
  });
}

export const startConnecting = (current_password: string) =>
  apiPost<{ authUrl: string }>(`${BASE}/account/connect`, { current_password });

export const finishConnecting = (code: string, state: string) =>
  apiPost<SharedAccount>(`${BASE}/account/connect/finish`, { code, state });

export function useDisconnectAccount(): UseMutationResult<{ signed_out: boolean }, ApiError, string> {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (current_password) => apiPost(`${BASE}/account/disconnect`, { current_password }),
    onSuccess: ({ signed_out }) => {
      // Asking again after the session ended would only be refused.
      if (!signed_out) void client.invalidateQueries({ queryKey: ACCOUNT });
    }
  });
}

/** For somebody else. An account that came from NeroID has no password here, so it is given one first. */
export function useDisconnectPerson(
  orgId: string
): UseMutationResult<unknown, ApiError, { userId: string; current_password: string; password?: string }> {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ userId, current_password, password }) => {
      const id = encodeURIComponent(userId);
      if (password) await apiPut(`/users/${id}`, { password, current_password });
      return apiPost(`${BASE}/people/${id}/disconnect`, { current_password });
    },
    // Also after a refusal: the password may be set, or somebody else may have disconnected them.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: membersKey(orgId) });
      void client.invalidateQueries({ queryKey: CONNECTION });
    }
  });
}

export interface SharedKey {
  kid: string;
  /** RFC 7638, base64url: what the server of NeroID prints too. */
  thumbprint: string;
}

export type SharedConnection =
  | { configured: false }
  | {
      configured: true;
      enabled: boolean;
      organization_id: string;
      issuer_url: string;
      client_id: string;
      redirect_uri: string;
      groups: Record<string, string>;
      linked_use_password: boolean;
      keys: SharedKey[];
      trouble: string | null;
      trouble_since: string | null;
      people: number;
      people_without_password: number;
      people_refused: number;
    };

const CONNECTION = ['shared-sign-in', 'connection'] as const;

export function useSharedConnection(enabled: boolean): UseQueryResult<SharedConnection, ApiError> {
  return useQuery({
    queryKey: CONNECTION,
    enabled,
    queryFn: ({ signal }) => apiGet<SharedConnection>(`${BASE}/connection`, { signal })
  });
}

export interface SharedLook {
  keys: SharedKey[];
  groups: Record<string, string>;
}

export const lookAt = (issuer_url: string) => apiPost<SharedLook>(`${BASE}/connection/look`, { issuer_url });

export type ConnectionChange =
  | { do: 'set'; body: Record<string, unknown> }
  | { do: 'keys'; body: { keys: string[]; current_password: string } }
  | { do: 'change'; body: { enabled?: boolean; linked_use_password?: boolean; current_password: string } }
  | { do: 'remove'; body: { leave_people?: boolean; current_password: string } };

export function useChangeConnection(): UseMutationResult<SharedConnection, ApiError, ConnectionChange> {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ do: what, body }) => {
      const path = `${BASE}/connection`;
      if (what === 'set') return apiPut<SharedConnection>(path, body);
      if (what === 'keys') return apiPost<SharedConnection>(`${path}/keys`, body);
      if (what === 'change') return apiPatch<SharedConnection>(path, body);
      return apiDelete<SharedConnection>(path, { body });
    },
    onSuccess: (now) => {
      client.setQueryData(CONNECTION, now);
      void client.invalidateQueries({ queryKey: ACCOUNT });
    }
  });
}
