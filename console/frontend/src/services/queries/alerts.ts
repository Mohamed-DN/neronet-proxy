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
export type BotOf = '/alerts' | '/server-watch' | `/bots/${string}`;

export interface ProgramBot {
  id: string;
  name: string;
  /** Null for programs that write through the bot of the server. */
  username: string | null;
  through_home: boolean;
  /** The bot that writes there as well, by the name it was connected with (ADR 0103). */
  sender_name?: string | null;
  /** Whether addresses in what they say are passed on. */
  links: boolean;
  refused: boolean;
  /** These two are about who asks. */
  linked: boolean;
  failed: boolean;
  /** How many API keys send through it. */
  keys: number;
}

/** The bots of other programs (ADR 0102). An older server has no such route, and then there is no data. */
export const useProgramBots = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: [...queryKeys.alerts, 'bots'],
    queryFn: ({ signal }) =>
      apiRequest<{ bots: ProgramBot[]; may_manage: boolean; may_link: boolean }>('/bots', { signal })
  });

/** Sets a bot, or a new token of it. Without `of`, one more bot for programs. */
export const useSetBot = (of?: BotOf) =>
  useAlertMutation(
    (body: { name?: string; token: string; current_password: string; totp_code?: string; replace?: boolean }) =>
      apiRequest<{ id?: string }>(of ? `${of}/telegram` : '/bots', { method: of ? 'PUT' : 'POST', body })
  );

export const useRemoveBot = (of: BotOf) =>
  useAlertMutation((body: { current_password: string; totp_code?: string }) =>
    apiRequest(`${of}/telegram`, { method: 'DELETE', body })
  );

/** Programs that write through the bot of the server, under a name of their own. */
export const useAddThroughHome = () =>
  useAlertMutation((name: string) => apiRequest('/bots/through-home', { method: 'POST', body: { name } }));

/** Hears them in the own chat with that bot. */
export const useJoinBot = () =>
  useAlertMutation((of: BotOf) =>
    apiRequest<{ outcome: 'sent' | 'failed' | 'gone' }>(`${of}/telegram/chat`, { method: 'PUT' })
  );

/** Another name, here and in Telegram. `renamed_there` is false when Telegram did not take it. */
export const useRenameBot = (of: BotOf) =>
  useAlertMutation((body: { name: string; links?: boolean }) =>
    apiRequest<{ renamed_there: boolean }>(`${of}/telegram/name`, { method: 'PUT', body })
  );

/** Each alert of the server through both bots. */
export const useDoubleAlerts = () =>
  useAlertMutation((on: boolean) => apiRequest('/server-watch/telegram/double', { method: 'PUT', body: { on } }));

/** Makes a bot from the first one (ADR 0100): the address of the form in Telegram, good for ten minutes. */
export const useStartMaking = (at: string) => ({
  start: useMutation({
    mutationFn: (body: { name: string; current_password: string; totp_code?: string }) =>
      apiRequest<{ url: string }>(at, { method: 'POST', body })
  }),
  stop: useMutation({ mutationFn: () => apiRequest(at, { method: 'DELETE' }) })
});

/** Whether the new bot is there. The first one listens only while this asks. */
export const useMaking = (at: string, url: string | undefined) =>
  useQuery({
    queryKey: [...queryKeys.telegramLink, url],
    queryFn: ({ signal }) =>
      apiRequest<{ state: 'none' | 'waiting' | 'came'; username?: string; number?: string; trouble?: string }>(at, {
        signal
      }),
    enabled: Boolean(url),
    refetchInterval: ({ state: { data } }) => (!data || data.state === 'waiting' ? 2000 : false),
    refetchIntervalInBackground: true
  });

/** The new bot is the one that the person made. */
export const useTakeMade = (at: string) =>
  useAlertMutation((replace: boolean) =>
    apiRequest<{ id?: string }>(`${at}/confirm`, { method: 'POST', body: { replace } })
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

/** Forgets the caller's chat with a bot other than the server's own. */
export const useDropChat = () =>
  useAlertMutation((of: BotOf) => apiRequest(`${of}/telegram/chat`, { method: 'DELETE' }));

/** A test through a bot of programs. */
export const useTryBot = () =>
  useAlertMutation((of: BotOf) => apiRequest<{ outcome: 'sent' | 'failed' }>(`${of}/telegram/try`, { method: 'POST' }));

/** What the caller may ask the first bot for, and what can be ticked (ADR 0103). */
export interface BotCommands {
  mine: { may: string[]; wake: string[]; expires_at: string } | null;
  computers: Array<{ id: string; name: string }>;
  /** Who else has commands, for whoever runs the platform. */
  others?: string[];
}

export const useBotCommands = () =>
  useQuery({
    queryKey: [...queryKeys.alerts, 'commands'],
    queryFn: ({ signal }) => apiRequest<BotCommands>('/bots/commands', { signal })
  });

/** Allows them for the caller, or ends them: the own ones with '', those of everybody with '/everybody'. */
export const useChangeCommands = () =>
  useAlertMutation((what: { set: object } | { end: '' | '/everybody' }) =>
    'set' in what
      ? apiRequest('/bots/commands', { method: 'PUT', body: what.set })
      : apiRequest(`/bots/commands${what.end}`, { method: 'DELETE' })
  );

/** The code that another bot has to send to the first one. */
export const useStartSender = (at: string) =>
  useMutation({
    mutationFn: (body: { username: string; current_password: string; totp_code?: string }) =>
      apiRequest<{ code: string; to: string }>(at, { method: 'POST', body })
  });

/** What it writes is passed over from now on. */
export const useDropSender = () =>
  useAlertMutation((of: BotOf) => apiRequest(`${of}/telegram/sender`, { method: 'DELETE' }));
