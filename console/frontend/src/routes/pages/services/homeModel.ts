import type { HomeThing, NetworkService } from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';
import { pickableDevices } from '../acl/ruleModel';

/** A service that is a whole home network (ADR 0061). */
export type Home = NetworkService & Required<Pick<NetworkService, 'lan_network' | 'mapped_network'>>;

export const isHome = (service: NetworkService): service is Home =>
  Boolean(service.lan_network && service.mapped_network);

/** The largest network that is opened whole; the server refuses a larger one. */
const SHORTEST_PREFIX = 16;

const toInt = (address: string) => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const toAddress = (n: number) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

function rangeOf(cidr: string) {
  const [address = '', bits = '32'] = cidr.split('/');
  const size = 2 ** (32 - Number(bits));
  const first = Math.floor(toInt(address) / size) * size;
  return { first, last: first + size - 1, bits: Number(bits) };
}

const within = (outer: string, inner: string) => {
  const [o, i] = [rangeOf(outer), rangeOf(inner)];
  return o.first <= i.first && i.last <= o.last;
};

/** The address in NeroNet that stands for one at home. */
export const mappedAddress = (home: Pick<Home, 'lan_network' | 'mapped_network'>, host: string) =>
  toAddress(rangeOf(home.mapped_network).first + toInt(host) - rangeOf(home.lan_network).first);

/**
 * Both ranges the way a person reads them: 192.168.1.x and 100.112.1.x. When the last numbers do not stay the same,
 * which happens only once the first ranges are used up, both are written out in full.
 */
export function readable(network: string, mapped: string): { network: string; mapped: string } {
  const { first, bits } = rangeOf(network);
  if (first % 65536 !== rangeOf(mapped).first % 65536) return { network, mapped };
  const short = (cidr: string) => {
    const [a, b, c] = cidr.split('.');
    return bits >= 24 ? `${a}.${b}.${c}.x` : `${a}.${b}.x.x`;
  };
  return { network: short(network), mapped: short(mapped) };
}

export interface Offer {
  node: MeshNode;
  network: string;
  /** The home this device already carries it for. */
  home: Home | null;
}

/** The networks that devices offer whole, one entry for each device and network. */
export function offersOf(nodes: readonly MeshNode[], services: readonly NetworkService[]): Offer[] {
  const homes = services.filter(isHome);
  return pickableDevices(nodes)
    .filter((node) => node.lan_whole)
    .flatMap((node) =>
      (node.lan_networks ?? [])
        .filter((network) => rangeOf(network).bits >= SHORTEST_PREFIX)
        .map((network) => ({
          node,
          network,
          home:
            homes.find(
              (h) => within(network, h.lan_network) && (h.carriers ?? []).some((c) => c.node_id === node.id)
            ) ?? null
        }))
    );
}

/** The homes already open whose addresses this device has around it too: the same home, or one that looks like it. */
export const alikeHomes = (network: string, services: readonly NetworkService[]): Home[] =>
  services.filter(isHome).filter((home) => within(network, home.lan_network));

/** The addresses the Internet sees a device at. The server passes on what the device measured. */
function publicAddresses(node: MeshNode | undefined): string[] {
  const seen = (node?.endpoints ?? []) as unknown[];
  return seen.flatMap((entry) => {
    const e = entry as { ip_address?: unknown; is_stun_discovered?: unknown } | null;
    return e && typeof e === 'object' && e.is_stun_discovered && typeof e.ip_address === 'string' ? [e.ip_address] : [];
  });
}

/** Whether two devices go out to the Internet from one address, as two in one home do. */
export function lookLikeOnePlace(node: MeshNode, others: readonly MeshNode[]): boolean {
  const mine = new Set(publicAddresses(node));
  return others.some((other) => publicAddresses(other).some((address) => mine.has(address)));
}

/** The names as they are sent: a line left empty is no name. */
export const writtenNames = (things: readonly HomeThing[]): HomeThing[] =>
  things.map((t) => ({ name: t.name.trim(), host: t.host.trim() })).filter((t) => t.name || t.host);
