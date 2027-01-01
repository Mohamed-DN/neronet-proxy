import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost } from './apiClient';

/** Whether this browser has passkeys at all: old ones do not, and none has them without https. */
export const canPasskeys = () => 'PublicKeyCredential' in window;

/** The person closed the browser's own window, or let it run out: no error. */
export const wasCancelled = (error: unknown) => (error as { name?: string } | null)?.name === 'NotAllowedError';

/*
 * The browsers' own functions for this (parseRequestOptionsFromJSON, toJSON) came in 2024 and 2025, long after passkeys.
 */
const bytes = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (one) => one.charCodeAt(0));
const text = (data: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(data)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

type Named = { id: string };
type Question = { challenge: string; user?: Named; excludeCredentials?: Named[] };

/** Asks the server for a question and the device for the answer, as the server wants it back. */
export async function askDevice(what: 'create' | 'get', path: string, body?: object) {
  const question = await apiPost<Question>(path, body);
  const key = (one: Named) => ({ ...one, id: bytes(one.id) });
  const publicKey = {
    ...question,
    challenge: bytes(question.challenge),
    ...(question.user && { user: key(question.user) }),
    excludeCredentials: question.excludeCredentials?.map(key)
  };
  const { id, type, response } = (await navigator.credentials[what]({ publicKey } as never)) as PublicKeyCredential;
  const said = response as unknown as Record<string, unknown> & { getTransports?: () => string[] };
  const sent: Record<string, unknown> = { transports: said.getTransports?.() };
  // What a new key and a signature consist of, whichever this is.
  for (const part in said) {
    const data = said[part];
    if (data instanceof ArrayBuffer) sent[part] = text(data);
  }
  return { id, rawId: id, type, response: sent };
}

export interface Passkey {
  id: string;
  name: string;
  /** The name of the console it was made at: it works at no other. */
  host: string;
  created_at: string;
  last_used_at: string | null;
}

export interface OwnPasskeys {
  passkeys: Passkey[];
  code_needed: boolean;
  /** Why none can be added now, or null. */
  not_now: string | null;
}

const KEY = ['passkeys'];
const here = () => `?host=${location.hostname}`;

/** For the sign-in page: whether anybody has one for this address. */
export const usePasskeyOffer = (ask: boolean) =>
  useQuery({
    queryKey: ['passkeys', 'offer'],
    enabled: ask,
    retry: false,
    queryFn: ({ signal }) => apiGet<{ offered: boolean }>(`/auth/passkeys/offer${here()}`, { signal })
  });

export const usePasskeys = () =>
  useQuery({ queryKey: KEY, queryFn: ({ signal }) => apiGet<OwnPasskeys>(`/passkeys${here()}`, { signal }) });

function usePasskeyChange<I>(mutationFn: (input: I) => Promise<unknown>, onSuccess?: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess,
    onSettled: () => void client.invalidateQueries({ queryKey: KEY })
  });
}

export const useAddPasskey = (onSuccess: () => void) =>
  usePasskeyChange(
    async ({ name, ...proof }: { name: string; current_password: string; totp_code: string }) =>
      apiPost('/passkeys', { name, response: await askDevice('create', '/passkeys/start', proof) }),
    onSuccess
  );

export const useRemovePasskey = () => usePasskeyChange((id: string) => apiDelete(`/passkeys/${id}`));
