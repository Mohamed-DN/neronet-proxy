import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** What a gateway or an exit does with the names it is asked for (ADR 0072). */
export type FilterMode = 'none' | 'lists' | 'own';
export type NameListId = 'ads' | 'ads_strict' | 'danger';

export interface FilterDevice {
  id: string;
  name: string;
  online: boolean;
  /** Whether its NeroNet is new enough. */
  ready: boolean;
  mode: FilterMode;
  /** The address of the home's own filter, with its port. */
  resolver: string | null;
  /** What the device last said; null until it does. */
  state: 'on' | 'loading' | 'old' | 'failed' | 'silent' | 'refused' | null;
  entries: number;
}

export interface NameFilterData {
  lists: { id: NameListId; on: boolean; entries: number; fetched_at: string | null; failing: boolean }[];
  exceptions: string[];
  devices: FilterDevice[];
}

const waits = (d: FilterDevice) => d.mode !== 'none' && (d.state === null || d.state === 'loading');

export function useNameFilter() {
  return useQuery({
    queryKey: queryKeys.nameFilter,
    queryFn: ({ signal }) => apiRequest<NameFilterData>('/name-filter', { signal }),
    // A device says how it is with its next beat, after a choice and by itself.
    refetchInterval: ({ state }) => (state.data?.devices.some(waits) ? 5_000 : 60_000)
  });
}

function useChange<Body>(path: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Body) => apiRequest<NameFilterData>(path, { method: 'PUT', body }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.nameFilter, data);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    }
  });
}

export const useChooseFilter = (deviceId: string) =>
  useChange<{ mode: FilterMode; resolver?: string }>(`/name-filter/devices/${encodeURIComponent(deviceId)}`);

export const useChangeLists = () => useChange<{ lists?: NameListId[]; exceptions?: string[] }>('/name-filter');
