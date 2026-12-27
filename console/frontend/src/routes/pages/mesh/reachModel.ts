import type { PersonsWay } from '../../../services/queries/serviceCheck';

/** The stops of the way of a person to a service (ADR 0093), in the order somebody passes them. */
export const STOPS = ['device', 'access', 'computer', 'program'] as const;
export type Stop = (typeof STOPS)[number];

export type Repair = 'devices' | 'device' | 'rules' | 'subnets' | 'services' | 'allow' | 'wake';

/** Reasons to be closed that have words of their own. Any other one is only said to be closed. */
const CLOSED: Record<string, Repair> = { rule: 'rules', subnet: 'subnets', outdated: 'devices', hours: 'services' };

export interface End {
  at: Stop;
  /** Its words are `why.*` in reach.json. */
  why: string;
  repair?: Repair;
  /** The device to open, for `device`. */
  node?: string;
  /** Not an end: the last stop is still being looked at, or nobody can look. */
  open?: boolean;
}

/** Where the way ends and the one thing that repairs it, or null when it gets through. */
export function endOf(way: PersonsWay): End | null {
  const { computer, program } = way;
  const from = way.devices.find((d) => d.id === way.via);
  if (!from) return { at: 'device', why: 'noDevice', repair: 'devices' };
  if (from.held || !from.connected) {
    return { at: 'device', why: from.held ?? 'away', repair: 'device', node: from.id };
  }
  if (way.access.length === 0) return { at: 'access', why: 'noAccess', repair: 'allow' };
  if (!way.allowed) {
    const repair = CLOSED[way.reason ?? ''];
    const named = way.rule?.description ? 'namedRule' : way.reason;
    return { at: 'access', why: repair && named ? named : 'closed', repair: repair ?? 'rules' };
  }
  if (!computer.on) {
    return { at: 'computer', why: computer.held ? 'held' : 'off', repair: 'device', node: computer.id };
  }
  if (program === 'answers') return null;
  if (program === 'asked') return { at: 'program', why: 'asked', open: true };
  if (program === 'unknown') {
    return way.partly
      ? { at: 'program', why: 'partly', repair: 'rules', open: true }
      : { at: 'program', why: 'unseen', open: true };
  }
  if (computer.wakes) return { at: 'program', why: 'asleep', repair: 'wake' };
  return { at: 'program', why: computer.beside ? 'beside' : 'silent' };
}
