import type { MapWay } from '../../../charts/ways';
import type { TopologyLink, TopologyNode } from '../../../services/types';
import { linkState, type LinkState } from '../topologyGraph';

/*
 * What one device reaches, as the lines that leave it. Pure, so it is tested without a
 * browser: the drawing (RouteMap) only places what comes out of here.
 */

export interface RouteStop {
  node: TopologyNode;
  link: TopologyLink;
  state: LinkState;
}

export interface RouteBranch {
  key: string;
  /** `via` runs through an interchange; the others leave the device directly. */
  kind: LinkState | 'via';
  /** The gateway or relay the branch runs through. `node` is missing for a relay that is not a device on the map. */
  via?: { id: string; node?: TopologyNode };
  stops: RouteStop[];
}

/** Branches in the order they leave: what works first, what a rule stops last. */
const ORDER: Array<RouteBranch['kind']> = [
  'direct',
  'via',
  'relayed',
  'unmeasured',
  'offline',
  'quarantined',
  'blocked'
];

/**
 * The gateway or relay between two devices, when something says there is one: a measured relayed
 * path names its relay, and a device that uses the WireGuard app always passes through its
 * gateway. A configured preference (`mode`, `relay_id`) is not a path.
 */
export function through(from: TopologyNode, to: TopologyNode, link: TopologyLink, state: LinkState): string | null {
  if (state === 'relayed') return link.transport_relay_id || '';
  if (state !== 'direct' && state !== 'unmeasured') return null;
  for (const end of [from, to]) {
    const gateway = end.device_kind === 'profile' ? end.gateway_node_id : null;
    if (typeof gateway === 'string' && gateway !== from.id && gateway !== to.id) return gateway;
  }
  return null;
}

export function routesFrom(
  id: string,
  nodes: ReadonlyMap<string, TopologyNode>,
  links: readonly TopologyLink[],
  now: number
): RouteBranch[] {
  const from = nodes.get(id);
  if (!from) return [];
  const branches = new Map<string, RouteBranch>();
  for (const link of links) {
    if (link.source !== id && link.target !== id) continue;
    const node = nodes.get(link.source === id ? link.target : link.source);
    if (!node || node.id === id) continue;
    const state = linkState(link, from, node, now);
    const via = through(from, node, link, state);
    // A relayed path whose relay is not named still is one branch of its own.
    const key = via ? `via:${via}` : state;
    const branch = branches.get(key) ?? {
      key,
      kind: via ? ('via' as const) : state,
      via: via ? { id: via, node: nodes.get(via) } : undefined,
      stops: []
    };
    branch.stops.push({ node, link, state });
    branches.set(key, branch);
  }
  const name = (node: TopologyNode) => (node.name || node.id).toLowerCase();
  const viaName = (branch: RouteBranch) => (branch.via?.node ? name(branch.via.node) : (branch.via?.id ?? ''));
  for (const branch of branches.values()) branch.stops.sort((a, b) => (name(a.node) < name(b.node) ? -1 : 1));
  return [...branches.values()].sort(
    (a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || (viaName(a) < viaName(b) ? -1 : 1)
  );
}

/** The id of a connection, the same whichever end the server names first. */
export const wayId = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** The connections between the stops of a small network, as the map draws them. */
export function waysToDraw(
  drawn: ReadonlyMap<string, TopologyNode>,
  links: readonly TopologyLink[],
  now: number,
  describe: (from: TopologyNode, to: TopologyNode, state: LinkState) => string
): MapWay[] {
  return links.flatMap((link): MapWay[] => {
    const from = drawn.get(link.source);
    const to = drawn.get(link.target);
    if (!from || !to || from === to) return [];
    const kind = linkState(link, from, to, now);
    return [
      {
        id: wayId(from.id, to.id),
        from: from.id,
        to: to.id,
        kind,
        through: through(from, to, link, kind) !== null,
        isolated: [from, to].filter((node) => node.is_quarantined).map((node) => node.id),
        description: describe(from, to, kind)
      }
    ];
  });
}

/** Whether a pair is stopped: by a rule, or because one of the two devices is blocked. */
export const isStopped = (state: LinkState) => state === 'blocked' || state === 'quarantined';
