import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import {
  alertSupport,
  browserLabel,
  currentAlertHash,
  subscribeBrowser,
  unsubscribeBrowser,
  type AlertSupport
} from '../browserAlerts';
import { queryKeys } from './keys';

export interface AlertBrowser {
  id: string;
  label: string;
  created_at: string;
  sent_at: string | null;
  /** Set while the last alert did not get through. */
  failed_at: string | null;
}

export interface AlertsData {
  support: AlertSupport;
  /** False for somebody who was an administrator: they can only remove what they turned on. */
  may_turn_on: boolean;
  public_key: string;
  /** This browser, when it is told. */
  here: AlertBrowser | null;
  others: AlertBrowser[];
}

interface Answer {
  may_turn_on?: boolean;
  public_key: string;
  browsers: Array<AlertBrowser & { endpoint_hash: string }>;
}

/** Your own browsers that are told what waits for an administrator (ADR 0056). */
export function useAlerts(): UseQueryResult<AlertsData, Error> {
  return useQuery({
    queryKey: queryKeys.alerts,
    queryFn: async ({ signal }) => {
      const [answer, support, hash] = await Promise.all([
        apiRequest<Answer>('/alerts', { signal }),
        alertSupport(),
        currentAlertHash()
      ]);
      const here = answer.browsers.find((b) => b.endpoint_hash === hash) ?? null;
      const may_turn_on = answer.may_turn_on !== false;
      return {
        support,
        may_turn_on,
        public_key: answer.public_key,
        here,
        others: answer.browsers.filter((b) => b !== here)
      };
    }
  });
}

/**
 * Whether an alert of this organisation would reach anybody, and a phone: a computer is off when the power is. Undefined for
 * who is not told and until it is known.
 */
export function useWhoHears(): { anybody?: boolean; phone?: boolean } {
  const { data } = useQuery({
    queryKey: [...queryKeys.alerts, 'heard'],
    queryFn: ({ signal }) =>
      apiRequest<{ anybody_hears?: boolean; phone_hears?: boolean } | null>('/alerts', { signal })
  });
  return { anybody: data?.anybody_hears, phone: data?.phone_hears };
}

function useAlertMutation<T, R>(request: (input: T) => Promise<R>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: request,
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.alerts })
  });
}

export const useTurnOnAlerts = () =>
  useAlertMutation(async ({ publicKey, language }: { publicKey: string; language: string }) => {
    const subscription = await subscribeBrowser(publicKey);
    try {
      return await apiRequest<{ id: string }>('/alerts/browser', {
        method: 'PUT',
        body: { subscription, label: browserLabel(), language: language.startsWith('it') ? 'it' : 'en' }
      });
    } catch (error) {
      await unsubscribeBrowser();
      throw error;
    }
  });

export const useTurnOffAlerts = () =>
  useAlertMutation(async ({ id, here }: { id: string; here: boolean }) => {
    await apiRequest(`/alerts/browser/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (here) await unsubscribeBrowser();
  });

export const useTryAlert = () =>
  useAlertMutation((id: string) =>
    apiRequest<{ outcome: 'sent' | 'failed' | 'gone' }>(`/alerts/browser/${encodeURIComponent(id)}/trial`, {
      method: 'POST'
    })
  );
