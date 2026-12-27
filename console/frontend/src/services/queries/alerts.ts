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
  /** The server's bot on Telegram (ADR 0086). Null without one, undefined where it is not for them or not known yet. */
  bot?: TelegramBot | null;
  /** The person's own chat, when it is told. */
  chat: AlertBrowser | null;
}

export interface TelegramBot {
  username: string;
  /** What people call it. Null shows where it belongs. */
  name?: string | null;
  /** Telegram no longer takes its token. */
  refused: boolean;
}

interface Answer {
  may_turn_on?: boolean;
  public_key: string;
  browsers: Array<AlertBrowser & { endpoint_hash: string; way?: 'browser' | 'telegram' }>;
  telegram?: TelegramBot | null;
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
      const chat = answer.browsers.find((b) => b.way === 'telegram') ?? null;
      return {
        support,
        may_turn_on,
        public_key: answer.public_key,
        here,
        // Who may hear nothing more has one list of what is left.
        others: answer.browsers.filter((b) => b !== here && (b !== chat || !may_turn_on)),
        bot: answer.telegram,
        chat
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
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.serverWatch });
      return queryClient.invalidateQueries({ queryKey: queryKeys.alerts });
    }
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

/** Whose bot it is: of the server, or the one that the device outside has for itself (ADR 0087). */
export type BotOf = '/alerts' | '/server-watch';

/** Sets a bot, or a new token of it. */
export const useSetBot = (of: BotOf) =>
  useAlertMutation((body: { token: string; current_password: string; totp_code?: string; replace?: boolean }) =>
    apiRequest(`${of}/telegram`, { method: 'PUT', body })
  );

export const useRemoveBot = (of: BotOf) =>
  useAlertMutation((password: string) =>
    apiRequest(`${of}/telegram`, { method: 'DELETE', body: { current_password: password } })
  );

/** Another name, here and in Telegram. `renamed_there` is false when Telegram did not take it. */
export const useRenameBot = (of: BotOf) =>
  useAlertMutation((name: string) =>
    apiRequest<{ renamed_there: boolean }>(`${of}/telegram/name`, { method: 'PUT', body: { name } })
  );

/** Each alert of the server through both bots. */
export const useDoubleAlerts = () =>
  useAlertMutation((on: boolean) => apiRequest('/server-watch/telegram/double', { method: 'PUT', body: { on } }));

/** Makes the second bot from the first (ADR 0100): the address of the form in Telegram, good for ten minutes. */
export const useStartMaking = () => ({
  start: useMutation({
    mutationFn: (body: { name: string; current_password: string; totp_code?: string }) =>
      apiRequest<{ url: string }>('/server-watch/telegram/make', { method: 'POST', body })
  }),
  stop: useMutation({ mutationFn: () => apiRequest('/server-watch/telegram/make', { method: 'DELETE' }) })
});

/** Whether the new bot is there. The first one listens only while this asks. */
export const useMaking = (url: string | undefined) =>
  useQuery({
    queryKey: [...queryKeys.telegramLink, url],
    queryFn: ({ signal }) =>
      apiRequest<{ state: 'none' | 'waiting' | 'came'; username?: string; trouble?: string }>(
        '/server-watch/telegram/make',
        { signal }
      ),
    enabled: Boolean(url),
    refetchInterval: ({ state: { data } }) => (!data || data.state === 'waiting' ? 2000 : false),
    refetchIntervalInBackground: true
  });

/** The new bot is the one that the person made. */
export const useTakeMade = () =>
  useAlertMutation((replace: boolean) =>
    apiRequest('/server-watch/telegram/make/confirm', { method: 'POST', body: { replace } })
  );

export interface TelegramLink {
  state: 'none' | 'waiting' | 'came';
  /** Chosen freely by whoever came. */
  name?: string;
  /** Belongs to one account of Telegram; null for one without. */
  username?: string | null;
  trouble?: string;
}

/** Asks for a link that opens the bot; good once and for ten minutes. */
export const useStartLink = (of: BotOf) =>
  useMutation({
    mutationFn: (language: string) =>
      apiRequest<{ url: string }>(`${of}/telegram/link`, {
        method: 'POST',
        body: {
          language: language.startsWith('it') ? 'it' : 'en',
          time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone
        }
      })
  });

/** How far it is. The bot listens only while this asks, also while the person is in Telegram and this page is behind. */
export const useTelegramLink = (of: BotOf, url: string | undefined) =>
  useQuery({
    queryKey: [...queryKeys.telegramLink, url],
    queryFn: ({ signal }) => apiRequest<TelegramLink>(`${of}/telegram/link`, { signal }),
    enabled: Boolean(url),
    refetchInterval: ({ state: { data } }) => (!data || data.state === 'waiting' ? 2000 : false),
    refetchIntervalInBackground: true
  });

/** Whether the one who came is the person at the page. */
export const useAnswerLink = (of: BotOf) =>
  useAlertMutation((mine: boolean) =>
    apiRequest<{ outcome?: 'sent' | 'failed' | 'gone' }>(`${of}/telegram/link${mine ? '/confirm' : ''}`, {
      method: mine ? 'POST' : 'DELETE'
    })
  );

/** Forgets the caller's chat with the bot of the device outside. */
export const useDropWatchChat = () =>
  useAlertMutation(() => apiRequest('/server-watch/telegram/chat', { method: 'DELETE' }));
