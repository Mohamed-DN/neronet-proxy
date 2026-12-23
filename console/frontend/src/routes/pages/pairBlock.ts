import type { AclRule } from '../../services/types';
import { LAST_PORT, destinationOf, singleAddress, sourceOf, trafficOf } from './acl/ruleModel';

/*
 * Blocking the connection between two devices, as access rules. Rules are read in order and the
 * first match decides, so a blocking rule counts only when no rule that allows comes before it.
 */

const FIRST_ORDER = 1;
/** Where a block goes on a network with no allowing rule: early, with room left before it. */
const USUAL_ORDER = 50;
/** What marks a rule as written by blocking a pair: by the map, or by the server's own link call. */
const FROM_THE_MAP = 'mesh-canvas-cut';
const MARKS = new Set([FROM_THE_MAP, 'Node explicit isolation']);

const actionOf = (rule: AclRule) => String(rule.action).toUpperCase();

/**
 * The two rules that stop everything between two devices, one per direction, ahead of every rule
 * that allows something. A disabled one counts too: it can be switched on later. Null when an
 * allowing rule already has the first order number.
 */
export function planPairBlock(a: string, b: string, rules: readonly AclRule[]): Partial<AclRule>[] | null {
  const allowing = rules.filter((rule) => actionOf(rule) !== 'DROP').map((rule) => rule.priority ?? 100);
  const priority = Math.min(USUAL_ORDER, ...allowing.map((order) => order - 1));
  if (priority < FIRST_ORDER) return null;
  const drop = (source: string, destination: string): Partial<AclRule> => ({
    priority,
    source_cidr: `${source}/32`,
    destination_cidr: `${destination}/32`,
    protocol: 'ALL',
    action: 'DROP',
    description: FROM_THE_MAP
  });
  return [drop(a, b), drop(b, a)];
}

/**
 * The rules an unblock takes away: the ones in force that stop everything between exactly these
 * two devices. One for a single port or protocol says something else and stays. So does a rule
 * somebody wrote by hand, as long as the pair also has the ones a block put there: an unblock
 * undoes the block and not more.
 */
export function pairBlocks(a: string, b: string, rules: readonly AclRule[]): AclRule[] {
  const blocks = rules.filter((rule) => {
    if (rule.enabled === false || actionOf(rule) !== 'DROP') return false;
    const { protocol, port_start, port_end } = trafficOf(rule);
    if (protocol !== 'ALL' || port_start !== 0 || port_end !== LAST_PORT) return false;
    const source = singleAddress(sourceOf(rule));
    const destination = singleAddress(destinationOf(rule));
    return (source === a && destination === b) || (source === b && destination === a);
  });
  const marked = blocks.filter((rule) => MARKS.has(rule.description ?? ''));
  return marked.length > 0 ? marked : blocks;
}
