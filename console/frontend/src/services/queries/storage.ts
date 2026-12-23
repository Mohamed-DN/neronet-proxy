import { useQuery } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** One thing that is wrong now, as the storage server says it (ADR 0059). It may know codes this console does not. */
export interface StorageProblem {
  code: string;
  severity: string;
  /** Seconds since 1970. */
  since: number;
  /** Two problems with one subject are about the same data. It is no name. */
  subject: string;
}

export interface StorageServer {
  node_id: string;
  device_name: string;
  server: string;
  heard_at: string;
  /** It has not spoken for five minutes, while its device has. What was wrong before may no longer be true. */
  silent: boolean;
  /** It said that it stops for a while, such as for a backup. */
  stopped: boolean;
  open: StorageProblem[];
}

export function useStorageServers() {
  return useQuery({
    queryKey: queryKeys.storage,
    queryFn: async ({ signal }) => {
      const res = await apiRequest<{ servers?: StorageServer[] } | null>('/storage', { signal });
      return res?.servers ?? [];
    },
    staleTime: 10_000,
    refetchInterval: 30_000
  });
}
