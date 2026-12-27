import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** File spaces on request (ADR 0071). */
export type SpaceStatus = 'waiting' | 'making' | 'open' | 'closing' | 'closed' | 'denied' | 'failed';

interface SpaceState {
  id: string;
  provider_id: string;
  name: string;
  size_gib: number;
  status: SpaceStatus;
  /** Why it could not be made, as a code. */
  failure: string | null;
  used_bytes: number | null;
  created_at: string;
  /** Another size is on its way. */
  resizing?: boolean;
  /** Its person has no password any more and waits for a new one. */
  password_asked_at?: string;
  /** The file server does not list it any more. */
  missing?: boolean;
  /** NeroNet cannot close it: its owner has to, there. */
  stuck?: boolean;
}

/** A space as its person sees it. Where it is comes only while it is open. */
export type MySpace = SpaceState & { provider_name: string; host?: string; password?: 'ready' | 'given' };

export interface SpaceOffer {
  id: string;
  name: string;
  max_gib: number;
  /** An administrator, who waits for nobody. */
  at_once?: boolean;
  free_spaces?: number;
  free_gib?: number;
}

export type ManagedSpace = SpaceState & {
  /** What the file server calls it: several can have had one name. Null until it is made. */
  number: number | null;
  user_id: string | null;
  username: string | null;
  reason: string;
  /** The last order was refused by the file server. */
  refused?: { kind: string; why: string };
};

export interface FileServer {
  id: string;
  name: string;
  host: string;
  max_gib: number;
  everyone_may_ask: boolean;
  service_id: string | null;
  /** There is a service, on a device that the caller may not know of. */
  service_hidden?: boolean;
  last_seen_at: string | null;
  /** False: its program only brings alerts, and nobody can ask for a space. */
  gives_spaces?: boolean;
  /** Its program says what is wrong with its disks and backups (ADR 0080). */
  storage_alerts?: boolean;
  /** Open there, and nobody here knows them: made after the backup that NeroNet came back from. */
  unknown?: { number: number; name: string }[];
  rights: { user_id: string; username: string; free_spaces: number; free_gib: number }[];
  spaces: ManagedSpace[];
}

export type FileServerFields = Pick<FileServer, 'name' | 'host' | 'max_gib' | 'service_id' | 'everyone_may_ask'>;

/** Something is on its way to the file server, which looks every few seconds. */
const moving = (spaces: readonly SpaceState[]) =>
  spaces.some((s) => s.status === 'making' || (s.status === 'closing' && !s.stuck) || s.resizing);
const every = (spaces: readonly SpaceState[]) => (moving(spaces) ? 3_000 : 30_000);

export function useMySpaces(): UseQueryResult<{ providers: SpaceOffer[]; spaces: MySpace[] }, Error> {
  return useQuery({
    queryKey: queryKeys.spacesMine,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ providers?: SpaceOffer[]; spaces?: MySpace[] }>('/spaces/mine', { signal });
      return { providers: res?.providers ?? [], spaces: res?.spaces ?? [] };
    },
    refetchInterval: ({ state }) => every(state.data?.spaces ?? [])
  });
}

export function useFileServers(enabled = true, poll = true): UseQueryResult<FileServer[], Error> {
  return useQuery({
    queryKey: queryKeys.spacesAll,
    enabled,
    queryFn: async ({ signal }) =>
      (await apiRequest<{ providers?: FileServer[] }>('/spaces', { signal }))?.providers ?? [],
    refetchInterval: ({ state }) => poll && every((state.data ?? []).flatMap((server) => server.spaces))
  });
}

function useSpaceMutation<T, R = unknown>(request: (input: T) => Promise<R>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    // Passwords and tokens are among the answers: gone with the dialog that shows them.
    gcTime: 0,
    // An open space can come with the access to a service.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.spaces }),
        queryClient.invalidateQueries({ queryKey: queryKeys.services })
      ])
  });
}

const spacePath = (id: string, what: string) => `/spaces/${encodeURIComponent(id)}/${what}`;
const serverPath = (id: string) => `/spaces/providers/${encodeURIComponent(id)}`;

export const useAskForSpace = () =>
  useSpaceMutation(
    (body: { provider_id: string; name: string; size_gib: number; reason: string }): Promise<{ status: SpaceStatus }> =>
      apiRequest('/spaces', { method: 'POST', body })
  );

export const useTakeBackSpace = () =>
  useSpaceMutation((id: string) => apiRequest(spacePath(id, 'request'), { method: 'DELETE' }));

export const useCloseSpace = () =>
  useSpaceMutation((id: string) => apiRequest(spacePath(id, 'close'), { method: 'POST' }));

/** The first password of a space. The file server makes it while the page waits, up to 45 seconds. */
export const useSpacePassword = () =>
  useSpaceMutation(
    ({ id, ...body }: { id: string; current_password: string }): Promise<{ password: string }> =>
      apiRequest(spacePath(id, 'password'), { method: 'POST', body })
  );

/** Asks for another password, which the owner of the file server makes there; or says that it was done. */
export const useNewSpacePassword = () =>
  useSpaceMutation(({ id, wanted }: { id: string; wanted: boolean }) =>
    apiRequest(spacePath(id, 'new-password'), { method: wanted ? 'POST' : 'DELETE' })
  );

export const useDecideSpace = () =>
  useSpaceMutation(({ id, approve }: { id: string; approve: boolean }) =>
    apiRequest(spacePath(id, 'decision'), { method: 'POST', body: { approve } })
  );

export const useResizeSpace = () =>
  useSpaceMutation(({ id, size_gib }: { id: string; size_gib: number }) =>
    apiRequest(spacePath(id, 'size'), { method: 'PUT', body: { size_gib } })
  );

export const useAddFileServer = () =>
  useSpaceMutation(
    (body: FileServerFields & { current_password: string }): Promise<{ token: string }> =>
      apiRequest('/spaces/providers', { method: 'POST', body })
  );

export const useChangeFileServer = () =>
  useSpaceMutation(({ id, ...body }: Partial<FileServerFields> & { id: string; current_password?: string }) =>
    apiRequest(serverPath(id), { method: 'PATCH', body })
  );

export const useNewToken = () =>
  useSpaceMutation(
    ({ id, ...body }: { id: string; current_password: string }): Promise<{ token: string }> =>
      apiRequest(`${serverPath(id)}/token`, { method: 'POST', body })
  );

export const useRemoveFileServer = () =>
  useSpaceMutation((id: string) => apiRequest(serverPath(id), { method: 'DELETE' }));

/** What a person gets without a yes. Null takes the right away. */
export const useSetSpaceRight = () =>
  useSpaceMutation(
    ({ id, user, right }: { id: string; user: string; right: { free_spaces: number; free_gib: number } | null }) =>
      apiRequest(`${serverPath(id)}/people/${encodeURIComponent(user)}`, {
        method: right ? 'PUT' : 'DELETE',
        ...(right && { body: right })
      })
  );
