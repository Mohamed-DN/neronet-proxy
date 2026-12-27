/** The days and hours an access holds on, as the server takes and gives them (ADR 0091). Monday is 1. */
export interface Hours {
  days: number[];
  from: string;
  to: string;
  /** The zone they are meant in: that of whoever gave the access. */
  time_zone?: string;
}

export const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The first of January 2024 was a Monday. */
export const dayName = (locale: string, day: number, weekday: 'long' | 'short' | 'narrow'): string =>
  new Intl.DateTimeFormat(locale, { weekday, timeZone: 'UTC' }).format(Date.UTC(2024, 0, day));

/** "Mon-Fri" or "Mon, Wed": three days or more in a row are one stretch, which may go over Sunday. */
export function daysWords(locale: string, days: readonly number[]): string {
  const name = (day: number) => dayName(locale, day, 'short');
  const has = (day: number) => days.includes(((day + 6) % 7) + 1);
  const words: string[] = [];
  for (let day = 1; day <= 7; day++) {
    if (!has(day) || (has(day - 1) && days.length < 7)) continue;
    let last = day;
    while (has(last + 1) && last < day + 6) last++;
    if (last - day > 1) words.push(`${name(day)}-${name(last)}`);
    else for (let one = day; one <= last; one++) words.push(name(one));
    if (days.length === 7) break;
  }
  return words.join(', ');
}

/** 09:00 as a clock says it: 9:00. */
export const clock = (time: string): string => time.replace(/^0(?=\d)/, '');

/** Until when it goes on the day after: the same hour is a whole day. */
export const overNight = ({ from, to }: Hours): boolean => Boolean(from && to) && to <= from;

/** "Mon-Fri 9:00-17:00", with the zone only for a reader in another one. */
export function hoursWords(locale: string, hours: Hours): string {
  const { from, to, time_zone: zone } = hours;
  const wholeDays = from === '00:00' && to === from;
  const other =
    zone &&
    zone !== HERE &&
    new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: 'shortGeneric' })
      .formatToParts()
      .find((part) => part.type === 'timeZoneName')?.value;
  return `${daysWords(locale, hours.days)}${wholeDays ? '' : ` ${clock(from)}-${clock(to)}`}${other ? ` (${other})` : ''}`;
}
