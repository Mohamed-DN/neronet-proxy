import type { PersonsWay } from '../../../services/queries/serviceCheck';

/** The stops of the way of a person to a service (ADR 0093), in the order somebody passes them. */
export const STOPS = ['device', 'access', 'computer', 'program'] as const;
export type Stop = (typeof STOPS)[number];

export type Repair = 'devices' | 'device' | 'rules' | 'subnets' | 'services' | 'allow' | 'wake';

/** Why an access is closed all the same, and where that is changed. Of a reason not known here only that it is closed. */
const CLOSED: Record<string, Repair> = { rule: 'rules', subnet: 'subnets', outdated: 'devices', hours: 'services' };

export interface End {
  at: Stop;
  /** Its words are `why.*` in reach.json. */
  why: string;
  repair?: Repair;
  /** The device to open, for `device`. */
  node?: string;
  /** Somebody or a rule keeps it closed. Otherwise something is missing, off or late. */
  barred?: boolean;
  /** Not an end: the last stop is still being looked at, or nobody can look. */
  open?: boolean;
}

/** Where the way ends and the one thing that repairs it, or null when it gets through. */
export function endOf(way: PersonsWay): End | null {
  const { computer, program } = way;
  const from = way.devices.find((d) => d.id === way.via);
  if (!from) return { at: 'device', why: 'noDevice', repair: 'devices' };
  if (from.held || !from.connected) {
    return {
      at: 'device',
      why: from.held ?? 'away',
      repair: 'device',
      node: from.id,
      ...(from.held === 'isolated' && { barred: true })
    };
  }
  if (way.access.length === 0) return { at: 'access', why: 'noAccess', repair: 'allow', barred: true };
  if (!way.allowed) {
    const reason = way.reason && CLOSED[way.reason] ? way.reason : 'closed';
    return {
      at: 'access',
      why: way.rule?.description ? 'namedRule' : reason,
      repair: CLOSED[reason] ?? 'rules',
      ...((reason === 'rule' || reason === 'closed') && { barred: true })
    };
  }
  if (!computer.on) {
    return {
      at: 'computer',
      why: computer.held ? 'held' : 'off',
      repair: 'device',
      node: computer.id,
      ...(computer.held && { barred: true })
    };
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
