import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiDelete, apiGet, apiPost, apiPut } from '../apiClient';
import { queryKeys } from './keys';
import type { ServiceKind } from './services';

/** A way in for a visitor without an account: to the chosen services, until its end (ADR 0090). */
export interface Pass {
  id: string;
  name: string;
  ends_at: string;
  last_seen_at?: string | null;
  created_by: { id: string; name: string } | null;
  services: Array<{ id: string; name: string; kind: ServiceKind }>;
}

export interface NewPass {
  pass: Pass;
  profile: { address: string; server_public_key: string; endpoint: string; allowed_ips: string[] };
  open: Array<{ service_id: string; name: string; kind: ServiceKind; address: string; port: number }>;
}

export const usePasses = (enabled = true) =>
  useQuery({
    queryKey: queryKeys.passes,
    enabled,
    queryFn: ({ signal }) => apiGet<{ passes: Pass[]; can_make: boolean; reason?: string }>('/passes', { signal })
  });

/** A pass is a device, and an entry of the list of each of its services. */
function usePassMutation<T, R>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () =>
      Promise.all(
        [queryKeys.passes, queryKeys.nodes, queryKeys.services].map((queryKey) =>
          client.invalidateQueries({ queryKey })
        )
      )
  });
}

const pathOf = (id: string) => `/passes/${encodeURIComponent(id)}`;

export const useMakePass = () =>
  usePassMutation(
    (body: { name: string; public_key: string; preshared_key: string; service_ids: string[]; minutes: number }) =>
      apiPost<NewPass>('/passes', body)
  );

export const useMovePassEnd = () =>
  usePassMutation(({ id, minutes }: { id: string; minutes: number }) => apiPut(`${pathOf(id)}/end`, { minutes }));

export const useTakeBackPass = () => usePassMutation((id: string) => apiDelete(pathOf(id)));
