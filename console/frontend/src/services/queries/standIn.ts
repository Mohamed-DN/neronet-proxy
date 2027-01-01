import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import { apiRequest } from '../apiClient';
import { queryKeys } from './keys';

type Phase = 'home' | 'question' | 'survival' | 'return' | 'closing' | 'lost';
export type Trouble = 'silent' | 'refuses' | 'answers_wrong' | 'nobody_to_write_to' | 'certificate_ends';

interface Key {
  key: string;
  /** Its short print, as the other computer shows it. */
  print: string;
}

export interface Partner extends Partial<Key> {
  url: string;
  heard_at: string | null;
  trouble: Trouble | null;
}

/** What the standby server blocked. */
export interface Blocked {
  id: string;
  kind: 'device' | 'person';
  person: string | null;
  devices: string[];
  closed_at: string;
  lifted_at: string | null;
}

/** What somebody it had blocked made here meanwhile. */
export interface Held {
  id: string;
  kind: 'device' | 'person' | 'role' | 'access' | 'member' | 'rule' | 'relay' | 'change';
  name: string | null;
  /** False for what could not be held back. */
  stopped: boolean;
  because_of: string | null;
  made_at: string | null;
}

/** Survival mode (ADR 0097), as `GET /stand-in` tells it. */
export interface StandIn {
  on: boolean;
  prepared: boolean;
  home?: Key | null;
  stand_in?: Partner | null;
  judge?: Partner | null;
  /** Switched off here, and the witness has not heard of it. */
  judge_still_on?: boolean;
  backup_days?: number;
  phase?: Phase | null;
  additions_wait?: boolean;
  /** `left` are names of what is blocked on the stand-in alone. */
  list?: { missing: boolean; trouble?: string | null; left?: string[] };
  box?: { ready: boolean; sent_at: string | null };
  drill_until?: string | null;
  telegram?: boolean;
  codes?: { left: number };
  devices?: { all: number; able: number };
  closed?: Blocked[];
  held?: Held[];
}

export type StandInState = 'off' | 'test' | 'question' | 'active' | 'returning' | 'notReady' | 'settingUp' | 'ready';

/** How it stands, in one word for every place that shows it. */
export function standInState({
  on,
  drill_until: drill,
  phase,
  judge,
  stand_in: standIn,
  box,
  list
}: StandIn): StandInState {
  if (!on) return 'off';
  if (drill) return 'test';
  if (phase === 'question') return 'question';
  if (phase === 'survival') return 'active';
  // Also while the list of what was blocked there is not read to its end: not all is as it was.
  if (phase === 'return' || phase === 'closing' || list?.missing) return 'returning';
  if (judge?.trouble || standIn?.trouble) return 'notReady';
  return phase === 'home' && box?.ready && box.sent_at ? 'ready' : 'settingUp';
}

/** Whether another server commands, or did a moment ago. */
export const standsIn = ({ on, phase }: StandIn): boolean =>
  on && ['survival', 'return', 'closing'].includes(phase ?? '');

/** Only the platform's administrators may ask. */
export const useStandIn = (enabled = true): UseQueryResult<StandIn, Error> =>
  useQuery({
    enabled,
    queryKey: queryKeys.standIn,
    queryFn: ({ signal }) => apiRequest<StandIn>('/stand-in', { signal }),
    refetchInterval: ({ state: { data } }) =>
      !data || (!data.on && !data.judge_still_on) ? false : standInState(data) === 'ready' ? 60_000 : 5000
  });

/** Changes it. The server answers with how it is then. */
export function useChangeStandIn<T extends object | void = void>(method: 'PUT' | 'POST' | 'DELETE', path = '') {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: T) => apiRequest<StandIn>(`/stand-in${path}`, { method, ...(body && { body: body as object }) }),
    onSuccess: (data) => queryClient.setQueryData(queryKeys.standIn, data)
  });
}

/** Answers with the codes themselves, this one time. */
export function useMakeStandInCodes() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (body: object) =>
      (await apiRequest<{ codes: string[] }>('/stand-in/codes', { method: 'POST', body })).codes,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.standIn })
  });
}

/** One entry: takes a block back, or decides about what waits. */
export function useSettleStandIn() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, decision }: { id: string; decision?: 'yes' | 'leave' }) =>
      apiRequest<StandIn>(`/stand-in/${decision ? `held/${id}` : `closed/${id}/lift`}`, {
        method: 'POST',
        ...(decision && { body: { decision } })
      }),
    onSuccess: (data) => queryClient.setQueryData(queryKeys.standIn, data),
    onError: () => void queryClient.invalidateQueries({ queryKey: queryKeys.standIn }),
    // A device or a person is back, or gone, in every list.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.nodes });
      void queryClient.invalidateQueries({ queryKey: queryKeys.users });
    }
  });
}
