import { describe, expect, it } from 'vitest';

import {
  clock,
  dayStart,
  gapAt,
  keptMinute,
  lastChanges,
  nextChange,
  readAt,
  readDay,
  sameTimeOn,
  statesAt,
  writeAt,
  type PastAnswer
} from './pastModel';

const FROM = 1_790_000_040;
const at = (minute: number, seconds = 0) => FROM + minute * 60 + seconds;
const answer: PastAnswer = {
  now: at(100),
  from: FROM,
  to: at(1440),
  gaps: [[at(40, 20), at(50, 20)]],
  devices: [
    {
      id: 'nas',
      states: [
        [at(0), 'on'],
        [at(10, 20), 'off'],
        [at(30, 20), 'on']
      ]
    },
    {
      id: 'phone',
      states: [
        [at(0), 'absent'],
        [at(10, 20), 'unmeasured'],
        [at(50, 20), 'blocked']
      ]
    },
    {
      id: 'gone',
      states: [
        [at(0), 'on'],
        [at(5), 'off']
      ]
    }
  ]
};
const names = new Map([
  ['nas', 'NAS'],
  ['phone', 'Phone'],
  ['new', 'New']
]);
const day = readDay(answer, names);

describe('the map of yesterday: the model', () => {
  it('counts the changes of the devices on the map, not the state a day began with', () => {
    expect(day.changes.map(({ minute, id, state }) => `${minute} ${id} ${state}`)).toEqual([
      '10 nas off',
      '10 phone unmeasured',
      '30 nas on',
      '50 phone blocked'
    ]);
  });

  it('shows a change from the minute it was sampled in, and a device without samples as absent', () => {
    const ids = [...names.keys()];
    const states = (minute: number, gap = false) => Object.fromEntries(statesAt(answer, ids, minute, gap));
    expect(states(9)).toEqual({ nas: 'on', phone: 'absent', new: 'absent' });
    expect(states(10)).toEqual({ nas: 'off', phone: 'unmeasured', new: 'absent' });
    expect(states(1439)).toEqual({ nas: 'on', phone: 'blocked', new: 'absent' });
    // Nobody measured: not off, not absent, not what was so before.
    expect(states(45, true)).toEqual({ nas: 'unmeasured', phone: 'unmeasured', new: 'unmeasured' });
  });

  it('knows a gap by its minutes without a sample', () => {
    expect(day.gaps).toEqual([[41, 50]]);
    expect(gapAt(day, 40)).toBeUndefined();
    expect(gapAt(day, 41)).toEqual([41, 50]);
    expect(gapAt(day, 50)).toBeUndefined();
  });

  it('goes from change to change, and stays where there is no other', () => {
    expect(nextChange(day, 0, 1)).toBe(10);
    expect(nextChange(day, 10, 1)).toBe(30);
    expect(nextChange(day, 50, 1)).toBeUndefined();
    expect(nextChange(day, 50, -1)).toBe(30);
    expect(nextChange(day, 10, -1)).toBeUndefined();
    expect(lastChanges(day, 9)).toEqual([]);
    expect(lastChanges(day, 25).map((change) => change.id)).toEqual(['nas', 'phone']);
  });

  it('writes a minute into the address and reads nothing else', () => {
    const minute = Date.UTC(2026, 11, 26, 20, 40);
    expect(writeAt(minute)).toBe('20261226T2040Z');
    expect(readAt('20261226T2040Z')).toBe(minute);
    for (const text of [null, '', 'yesterday', '2026-12-26T20:40Z', '20261326T2040Z']) expect(readAt(text)).toBeNull();
  });

  it('keeps to the last seven days, on the clock of the reader', () => {
    const now = new Date(2026, 11, 27, 15, 0, 30).getTime();
    expect(keptMinute(now + 1e9, now)).toBe(new Date(2026, 11, 27, 15, 0).getTime());
    expect(keptMinute(0, now)).toBe(new Date(2026, 11, 21).getTime());
    expect(dayStart(now, -1)).toBe(new Date(2026, 11, 26).getTime());
    expect(sameTimeOn(dayStart(now, -2), now)).toBe(new Date(2026, 11, 25, 15, 0).getTime());
    expect(clock(new Date(2026, 11, 27, 0, 5).getTime())).toBe('00:05');
    expect(clock(new Date(2026, 11, 27, 21, 40).getTime())).toBe('21:40');
  });
});
