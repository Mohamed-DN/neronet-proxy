import { describe, expect, it } from 'vitest';

import { HERE, daysWords, hoursWords, overNight } from './hours';

describe('the days and hours of an access', () => {
  it.each([
    [[1, 2, 3, 4, 5], 'Mon-Fri', 'lun-ven'],
    [[1, 2, 3, 4, 5, 6, 7], 'Mon-Sun', 'lun-dom'],
    [[6, 7], 'Sat, Sun', 'sab, dom'],
    [[1, 6, 7], 'Sat-Mon', 'sab-lun'],
    [[1, 3, 5], 'Mon, Wed, Fri', 'lun, mer, ven'],
    [[5, 1, 2, 3], 'Mon-Wed, Fri', 'lun-mer, ven'],
    [[1, 7], 'Sun, Mon', 'dom, lun'],
    [[2], 'Tue', 'mar']
  ])('writes %j short', (days, en, it) => {
    expect(daysWords('en', days)).toBe(en);
    expect(daysWords('it', days)).toBe(it);
  });

  it('writes the hours as a clock does, and names the zone only when it is another one', () => {
    const work = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' };
    expect(hoursWords('en', { ...work, time_zone: HERE })).toBe('Mon-Fri 9:00-17:00');
    const other = HERE === 'Asia/Kolkata' ? 'Asia/Tokyo' : 'Asia/Kolkata';
    expect(hoursWords('en', { ...work, time_zone: other })).toMatch(/^Mon-Fri 9:00-17:00 \(.+\)$/);
    expect(hoursWords('en', { days: [6], from: '00:00', to: '00:00' })).toBe('Sat');
  });

  it('knows what goes on the day after', () => {
    expect(overNight({ days: [5], from: '22:00', to: '06:00' })).toBe(true);
    expect(overNight({ days: [5], from: '09:00', to: '09:00' })).toBe(true);
    expect(overNight({ days: [5], from: '09:00', to: '17:00' })).toBe(false);
    expect(overNight({ days: [5], from: '09:00', to: '' })).toBe(false);
  });
});
