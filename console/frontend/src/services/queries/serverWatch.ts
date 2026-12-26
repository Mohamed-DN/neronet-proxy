import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

export interface ServerWatch {
  watch: {
    /** Null for one in a hidden network. */
    name: string | null;
    state: 'ready' | 'preparing' | 'silent' | 'ended';
    trial: { sent: number | null; of: number | null; waiting: boolean } | null;
  } | null;
  /** Those that can be it now, and with which others each shares its way out to the Internet. */
  devices: Array<{ id: string; name: string; beside: string[] }>;
  anybody_hears: boolean;
}

/** The device that tells when this server does not answer (ADR 0085). Only the platform's administrators may ask. */
export const useServerWatch = (): UseQueryResult<ServerWatch, Error> =>
  useQuery({
    queryKey: queryKeys.serverWatch,
    queryFn: ({ signal }) => apiRequest<ServerWatch>('/server-watch', { signal }),
    refetchInterval: ({ state: { data } }) =>
      data?.watch?.trial?.waiting || data?.watch?.state === 'preparing' ? 3000 : false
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
