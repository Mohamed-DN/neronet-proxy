import { describe, expect, it } from 'vitest';

import {
  formatBitsPerSecond,
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelativeTime
} from './format';

describe('formatters', () => {
  it('follows the locale for numbers', () => {
    expect(formatNumber('en', 1234567.5, { maximumFractionDigits: 1 })).toBe('1,234,567.5');
    expect(formatNumber('it', 1234567.5, { maximumFractionDigits: 1 })).toBe('1.234.567,5');
  });

  it('follows the locale for percentages', () => {
    expect(formatPercent('en', 0.872, 1)).toBe('87.2%');
    expect(formatPercent('it', 0.872, 1)).toBe('87,2%');
  });

  it('follows the locale for dates', () => {
    const when = new Date(Date.UTC(2026, 8, 19, 10, 30));
    const english = formatDateTime('en', when, { now: new Date(2027, 0, 1) });
    const italian = formatDateTime('it', when, { now: new Date(2027, 0, 1) });
    expect(english).toMatch(/Sep 19, 2026/);
    expect(italian).toMatch(/19 set 2026/);
    expect(english).not.toBe(italian);
  });

  it('says the year only when it is not this year, on a clock of 24 hours', () => {
    const now = new Date(2026, 11, 27);
    const afternoon = new Date(2026, 8, 19, 14, 5, 9);
    expect(formatDateTime('en', afternoon, { now })).toBe('Sep 19, 14:05');
    expect(formatDateTime('it', afternoon, { now })).toBe('19 set, 14:05');
    expect(formatDateTime('en', afternoon, { now, seconds: true })).toBe('Sep 19, 14:05:09');
    expect(formatDateTime('en', new Date(2026, 0, 2, 0, 0), { now })).toBe('Jan 2, 00:00');
    expect(formatDate('en', new Date(2028, 2, 1), now)).toBe('Mar 1, 2028');
    expect(formatDate('it', new Date(2025, 11, 31), now)).toBe('31 dic 2025');
    expect(formatDate('it', afternoon, now)).toBe('19 set');
  });

  it('formats bytes in powers of ten with a translated unit', () => {
    expect(formatBytes('en', 512)).toBe('512 byte');
    expect(formatBytes('en', 1500)).toBe('1.5 kB');
    expect(formatBytes('it', 1500)).toBe('1,5 kB');
    // Powers of ten, as on the box of a disk: a space of 20 is 20 GB and not 21.5.
    expect(formatBytes('en', 20 * 1000 ** 3)).toBe('20.0 GB');
    expect(formatBytes('it', 2 * 1000 ** 4)).toBe('2,0 TB');
    expect(formatBytes('en', 1024 ** 3)).toBe('1.1 GB');
  });

  it('formats relative times against a fixed clock', () => {
    const now = new Date('2026-09-19T12:00:00Z');
    expect(formatRelativeTime('en', new Date('2026-09-19T11:57:00Z'), now)).toBe('3 minutes ago');
    expect(formatRelativeTime('it', new Date('2026-09-19T11:57:00Z'), now)).toBe('3 minuti fa');
    expect(formatRelativeTime('en', new Date('2026-09-18T12:00:00Z'), now)).toBe('yesterday');
  });

  it('formats throughput in decimal multiples of bits per second', () => {
    expect(formatBitsPerSecond('en', 950)).toBe('950 bit/s');
    expect(formatBitsPerSecond('en', 1_500_000)).toBe('1.5 Mbit/s');
  });

  it('formats durations', () => {
    expect(formatDuration('en', 0)).toBe('0m');
    expect(formatDuration('en', 3 * 3600 + 25 * 60)).toBe('3h 25m');
  });

  it('returns null for a value that was never measured, never a zero', () => {
    expect(formatNumber('en', null)).toBeNull();
    expect(formatNumber('en', undefined)).toBeNull();
    expect(formatNumber('en', Number.NaN)).toBeNull();
    expect(formatPercent('en', null)).toBeNull();
    expect(formatBytes('en', null)).toBeNull();
    expect(formatBitsPerSecond('en', null)).toBeNull();
    expect(formatDuration('en', null)).toBeNull();
    expect(formatDateTime('en', null)).toBeNull();
    expect(formatRelativeTime('en', null)).toBeNull();
  });

  it('returns null for a date it cannot parse instead of Invalid Date', () => {
    expect(formatDateTime('en', 'not a date')).toBeNull();
    expect(formatRelativeTime('en', 'not a date')).toBeNull();
  });

  it('still formats a real zero', () => {
    expect(formatNumber('en', 0)).toBe('0');
    expect(formatBytes('en', 0)).toBe('0 byte');
  });
});
