import type { PastState } from '../../../services/types';

/*
 * The map of yesterday (ADR 0094): from the server's changes to the state of each device at one minute. Pure, so it is
 * tested without a browser. A minute is counted from the start of its day, because a day can have 23 or 25 hours.
 */

/** The answer of GET /stats/past; times are Unix seconds. */
export interface PastAnswer {
  now: number;
  from: number;
  to: number;
  /** Times without samples: nothing is known of any device. */
  gaps: Array<[number, number]>;
  /** The first state of a device is the one at `from`, the others are changes. */
  devices: Array<{ id: string; states: Array<[number, PastState]> }>;
}

export interface PastChange {
  minute: number;
  id: string;
  state: PastState;
}

export interface PastDay {
  /** In the order they happened. */
  changes: PastChange[];
  /** From the first minute without a sample to the next one with a sample. */
  gaps: Array<[number, number]>;
}

export const PAST_DAYS = 7;
export const MINUTE = 60_000;

/** When a day began where the reader is: the one of `ms`, or `later` days after it. */
export function dayStart(ms: number, later = 0): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + later).getTime();
}

/** The same time of day on another day. */
export function sameTimeOn(start: number, at: number): number {
  const time = new Date(at);
  return new Date(start).setHours(time.getHours(), time.getMinutes());
}

/** "20261226T2040Z" in the address, or null for anything else. */
export function readAt(text: string | null): number | null {
  const parts = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)Z$/.exec(text ?? '');
  const at = parts ? Date.parse(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}Z`) : NaN;
  return Number.isNaN(at) ? null : at;
}

export const writeAt = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace(/[-:]/g, '')}Z`;

/** A whole minute of the days that are kept. */
export function keptMinute(at: number, now: number): number {
  return Math.floor(Math.min(Math.max(at, dayStart(now, 1 - PAST_DAYS)), now) / MINUTE) * MINUTE;
}

/** 24 hours in every language. */
export function clock(at: number): string {
  const date = new Date(at);
  return [date.getHours(), date.getMinutes()].map((part) => String(part).padStart(2, '0')).join(':');
}

/** What the strip and the two buttons need: the changes of the devices on the map. */
export function readDay(answer: PastAnswer, known: ReadonlyMap<string, unknown>): PastDay {
  const minute = (time: number) => (time - answer.from) / 60;
  return {
    changes: answer.devices
      .filter(({ id }) => known.has(id))
      .flatMap(({ id, states }) =>
        states.slice(1).map(([time, state]) => ({ minute: Math.floor(minute(time)), id, state }))
      )
      .sort((a, b) => a.minute - b.minute),
    gaps: answer.gaps
      .map(([from, to]): [number, number] => [Math.ceil(minute(from)), Math.floor(minute(to))])
      .filter(([from, to]) => to > from)
  };
}

export const gapAt = (day: PastDay, minute: number) => day.gaps.find(([from, to]) => from <= minute && minute < to);

/** The changes of the last minute up to this one in which something changed. */
export function lastChanges(day: PastDay, minute: number): PastChange[] {
  const last = day.changes.filter((change) => change.minute <= minute).at(-1);
  return day.changes.filter((change) => change.minute === last?.minute);
}

/** The minute of the change before or after this one. */
export function nextChange(day: PastDay, minute: number, step: 1 | -1): number | undefined {
  return step === 1
    ? day.changes.find((change) => change.minute > minute)?.minute
    : day.changes.filter((change) => change.minute < minute).at(-1)?.minute;
}

/** The state of each device at a minute; in a gap nothing was measured, whatever was so before it. */
export function statesAt(answer: PastAnswer, ids: string[], minute: number, gap: boolean): Map<string, PastState> {
  const end = answer.from + (minute + 1) * 60;
  const known = new Map(answer.devices.map(({ id, states }) => [id, states]));
  return new Map(
    ids.map((id) => [
      id,
      gap ? 'unmeasured' : ((known.get(id) ?? []).filter(([time]) => time < end).at(-1)?.[1] ?? 'absent')
    ])
  );
}
