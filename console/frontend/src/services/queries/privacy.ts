import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

/** How long the log may be kept; null is for good. The server knows the same list (ADR 0052). */
export type HistoryDays = 30 | 90 | 365 | null;

export interface PrivacySettings {
  history_days: HistoryDays;
  record_addresses: boolean;
  /** Whether the map shows when each device was connected (ADR 0094). */
  show_past: boolean;
}

export interface PrivacyData extends PrivacySettings {
  /** Only the person who runs the server: the log is one for all of it. */
  may_change: boolean;
  keeps: {
    sessions_days: number;
    apps_days: number;
    requests_days: number;
    decoys_days: number;
    alerts_days: number;
    traffic_days: number;
  };
  /** Only with may_change. */
  history?: { events?: number; oldest: string | null; copies: number; on_hold: boolean };
  /** Why the last change deleted nothing, when something stood in the way. */
  stopped?: string | null;
}

export function usePrivacy(): UseQueryResult<PrivacyData, Error> {
  return useQuery({
    queryKey: queryKeys.privacy,
    queryFn: ({ signal }) => apiRequest<PrivacyData>('/privacy', { signal }),
    staleTime: 60_000
  });
}

export function useChangePrivacy() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PrivacySettings) => apiRequest<PrivacyData>('/privacy', { method: 'PUT', body }),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKeys.privacy, data);
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
      queryClient.removeQueries({ queryKey: queryKeys.statsPast });
    }
  });
}
