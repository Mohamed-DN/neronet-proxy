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

/** The disk of the NeroNet server itself, while little room is left. Only who runs the platform is told. */
export interface ServerDisk {
  level: 'low' | 'full';
  free_bytes: number;
  total_bytes: number;
}

/** The last time in the past day that the NeroNet server itself was off. */
export interface ServerStop {
  stopped_at: string;
  back_at: string;
  /** It was on, and this device elsewhere could not reach it. */
  seen_by?: string | null;
}

interface Answer {
  servers?: StorageServer[];
  server_disk?: ServerDisk | null;
  server_stop?: ServerStop | null;
  /** The device that tells when this server does not answer; null when none was chosen. */
  server_watch?: { name: string; ended: boolean } | null;
  /** When the switch of the platform erases everything, once that is near. */
  erases_at?: string | null;
}

function useStorage<T>(select: (answer: Answer) => T) {
  return useQuery({
    queryKey: queryKeys.storage,
    queryFn: async ({ signal }) => (await apiRequest<Answer | null>('/storage', { signal })) ?? {},
    staleTime: 10_000,
    refetchInterval: 30_000,
    select
  });
}

const servers = (answer: Answer) => answer.servers ?? [];
const serverDisk = (answer: Answer) => answer.server_disk ?? null;
const serverStop = (answer: Answer) => answer.server_stop ?? null;
const serverWatch = (answer: Answer) => answer.server_watch;
const erasesAt = (answer: Answer) => answer.erases_at ?? null;
export const useStorageServers = () => useStorage(servers);
export const useServerDisk = () => useStorage(serverDisk);
export const useServerStop = () => useStorage(serverStop);
/** Undefined for who does not run the platform. */
export const useWatchBrief = () => useStorage(serverWatch);
export const useErasesAt = () => useStorage(erasesAt);
