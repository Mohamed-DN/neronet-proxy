import type { NewPass } from '../../../services/queries/passes';
import { buildProfileConfig } from '../../../devices/wgConfig';

export const PASS_ENDS = ['hours', 'today', 'tomorrow', 'weekend', 'week', 'own'] as const;
export type PassEnd = (typeof PASS_ENDS)[number];
/** `own` is what a datetime-local field holds. */
export interface EndChoice {
  end: PassEnd;
  own: string;
}
export const FIRST_END: EndChoice = { end: 'hours', own: '' };

const MINUTE = 60_000;
const SHORTEST = 15;
const LONGEST = 30 * 24 * 60;

/** Midnight at the end of the day that comes `days` after this one, by the clock of whoever chooses. */
const midnight = (now: Date, days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days + 1);

/** Minutes from now to the chosen end, or null for one the server would refuse. */
export function minutesTo({ end, own }: EndChoice, now = new Date()): number | null {
  const at = {
    hours: () => new Date(now.getTime() + 180 * MINUTE),
    today: () => midnight(now, 0),
    tomorrow: () => midnight(now, 1),
    weekend: () => midnight(now, 7 - now.getDay()),
    week: () => new Date(now.getTime() + 7 * 24 * 60 * MINUTE),
    own: () => new Date(own)
  }[end]();
  const minutes = Math.ceil((at.getTime() - now.getTime()) / MINUTE);
  return minutes >= SHORTEST && minutes <= LONGEST ? minutes : null;
}

/** Without an end that is over already, and without the weekend once today or tomorrow is its last day. */
export const endsOffered = (now = new Date()): PassEnd[] =>
  PASS_ENDS.filter((end) =>
    end === 'weekend' ? now.getDay() > 0 && now.getDay() < 6 : end === 'own' || minutesTo({ end, own: '' }, now)
  );

/**
 * What the WireGuard app of the visitor scans. No DNS line: after the end of the pass the phone would find no name at
 * all. Without our own notes the code has fewer squares, which an old camera reads better.
 */
export const passConfig = (keys: { privateKey: string; presharedKey: string }, { pass, profile }: NewPass): string =>
  buildProfileConfig(keys, {
    device_id: pass.id,
    name: pass.name,
    overlay_ipv4: profile.address.replace(/\/32$/, ''),
    gateway: { public_key: profile.server_public_key, endpoint: profile.endpoint },
    allowed_ips: profile.allowed_ips,
    dns: [],
    console_url: ''
  }).replace(/^#.*\n/gm, '');
