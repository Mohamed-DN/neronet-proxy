import { useQuery } from '@tanstack/react-query';

import { apiRequest, type ApiError } from '../apiClient';
import { queryKeys } from './keys';

export interface LoggedAlert {
  /** One of the kinds in alertWords.js; a newer server may know more of them. */
  kind: string;
  /** Not of a silent device while “Past” is turned off. */
  since?: string;
  ended_at?: string;
  count?: number;
  /** What it is about, where it still exists and is not hidden; with `target`, or not at all. */
  name?: string;
  target?: { type: 'device' | 'service' | 'person'; id: string };
}

export interface AlertsLog {
  now: LoggedAlert[];
  /** What ended in the last seven days, the latest first. */
  past: LoggedAlert[];
}

/** What needs somebody now, and what did in the last days (ADR 0095). `watch` for the page itself, which stays open. */
export function useAlertsLog(enabled: boolean, watch = false) {
  return useQuery<AlertsLog, ApiError>({
    queryKey: queryKeys.alertsLog,
    enabled,
    queryFn: ({ signal }) => apiRequest<AlertsLog>('/alerts/log', { signal }),
    refetchInterval: watch ? 30_000 : false
  });
}
