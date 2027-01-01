import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

export interface ServerWatch {
  watch: {
    /** Null for one in a hidden network. */
    name: string | null;
    state: 'ready' | 'preparing' | 'stuck' | 'silent' | 'ended';
    /** Whether it could write to Telegram. */
    can_write?: boolean;
    /** Perhaps in the server's own network, and nobody has said that this is fine. */
    beside_server?: boolean;
    trial: { sent: number | null; of: number | null; waiting: boolean } | null;
  } | null;
  /** Those that can be it now, and with which others each shares its way out to the Internet. */
  devices: Array<{ id: string; name: string; beside: string[]; beside_server?: boolean }>;
  /** Its own bot (ADR 0087). `in_use` ends with the watch it was given to, which still knows the token. */
  telegram?: {
    username: string;
    name?: string | null;
    refused: boolean;
    in_use: boolean;
    linked: boolean;
    /** Each alert of the server comes through this bot too. */
    doubled?: boolean;
  } | null;
  anybody_hears: boolean;
}

/** The device that tells when this server does not answer (ADR 0085). Only the platform's administrators may ask. */
export const useServerWatch = (enabled = true): UseQueryResult<ServerWatch, Error> =>
  useQuery({
    enabled,
    queryKey: queryKeys.serverWatch,
    queryFn: ({ signal }) => apiRequest<ServerWatch>('/server-watch', { signal }),
    refetchInterval: ({ state: { data } }) =>
      data?.watch?.trial?.waiting || ['preparing', 'stuck'].includes(data?.watch?.state ?? '') ? 3000 : false
  });

/** Changes it, or has it tried. The server answers with how it is then. */
export function useChangeServerWatch<T = void>(method: 'PUT' | 'POST' | 'DELETE') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: T) =>
      apiRequest<ServerWatch>(`/server-watch${method === 'POST' ? '/trial' : ''}`, {
        method,
        ...(body && { body: body as object })
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.serverWatch, data);
      void queryClient.invalidateQueries({ queryKey: queryKeys.storage });
    }
  });
}
