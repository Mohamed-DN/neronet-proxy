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
  /** The device it is on, or the file server whose program brings its lists (ADR 0080). */
  node_id?: string;
  provider_id?: string;
  device_name: string;
  server: string;
  heard_at: string;
  /**
   * `heard`: within five minutes. `silent`: not since, while its device is. `stopped`: it said that it stops for a while.
   * `unheard`: nothing is known now, because the device is away or no longer listens. The list is then an old one.
   */
  state: 'heard' | 'silent' | 'stopped' | 'unheard';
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
