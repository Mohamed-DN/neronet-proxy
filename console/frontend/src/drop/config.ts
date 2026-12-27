import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { apiGet, type ApiError } from '../services/apiClient';

export interface DropConfig {
  enabled: boolean;
  available: boolean;
  may_send: boolean;
  can_manage: boolean;
  max_bytes: number;
  lifetime_hours: number;
}

/** On its own, because the menus ask it too: a place to send files from is listed only where a gateway carries them. */
export function useDropConfig(): UseQueryResult<DropConfig, ApiError> {
  return useQuery({
    queryKey: ['drop', 'config'],
    queryFn: ({ signal }) => apiGet<DropConfig>('/drop/config', { signal }),
    staleTime: 60_000
  });
}
export const dropWorks = (config: DropConfig | undefined): boolean => Boolean(config?.enabled && config.available);
