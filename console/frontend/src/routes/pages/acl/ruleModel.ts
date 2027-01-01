import type { AclRule, MeshNode } from '../../../services/types';

/*
 * An access rule is stored as two address ranges, a protocol and two ports. People think of
 * it as "my laptop may open the NAS's shared folders". This file holds the translation both
 * ways, and the plan for protecting one device; nothing here talks to the server.
 */

/** Every address the network gives its devices. */
export const MESH_CIDR = '100.64.0.0/10';
export const ANY_CIDR = '0.0.0.0/0';
export const LAST_PORT = 65535;

export type Protocol = 'ALL' | 'TCP' | 'UDP' | 'ICMP';

export interface Traffic {
  protocol: Protocol;
  port_start: number;
  port_end: number;
}

export type ServiceId = 'all' | 'web' | 'https' | 'ssh' | 'smb' | 'nfs' | 'rdp' | 'print' | 'dns' | 'ping';

/** The services a person names. One entry is one rule, so each is a single port range. */
export const SERVICES: ReadonlyArray<{ id: ServiceId } & Traffic> = [
  { id: 'all', protocol: 'ALL', port_start: 0, port_end: LAST_PORT },
  { id: 'https', protocol: 'TCP', port_start: 443, port_end: 443 },
  { id: 'web', protocol: 'TCP', port_start: 80, port_end: 80 },
  { id: 'smb', protocol: 'TCP', port_start: 445, port_end: 445 },
  { id: 'nfs', protocol: 'TCP', port_start: 2049, port_end: 2049 },
  { id: 'ssh', protocol: 'TCP', port_start: 22, port_end: 22 },
  { id: 'rdp', protocol: 'TCP', port_start: 3389, port_end: 3389 },
  { id: 'print', protocol: 'TCP', port_start: 631, port_end: 631 },
  { id: 'dns', protocol: 'UDP', port_start: 53, port_end: 53 },
  { id: 'ping', protocol: 'ICMP', port_start: 0, port_end: LAST_PORT }
];

/** The rules that decide in one organisation: its own, and those of the whole platform. */
export const rulesOf = (organizationId: string | null | undefined, rules: readonly AclRule[]) =>
  rules.filter((r) => !r.organization_id || r.organization_id === organizationId);

/** Whether a rule for `cidr` also speaks about addresses outside the network. */
export function leavesTheMesh(cidr: string): boolean {
  if (!isAddressRange(cidr)) return false;
  const [address = '', bits = '32'] = cidr.trim().split('/');
  const [a, b] = address.split('.').map(Number);
  return Number(bits) < 10 || a !== 100 || (b! & 0b11000000) !== 64;
}

/** ICMP has no ports. A stored rule that names some matches nothing, and is mended when it is saved. */
export function trafficOf(rule: Partial<AclRule>): Traffic {
  const protocol = (rule.protocol || rule.proto || 'ALL').toUpperCase() as Protocol;
  if (protocol === 'ICMP') return { protocol, port_start: 0, port_end: LAST_PORT };
  return {
    protocol,
    port_start: rule.port_start ?? 0,
    port_end: rule.port_end ?? LAST_PORT
  };
}

/** The named service with exactly this protocol and range, or null: then it is shown as numbers. */
export function serviceOf(traffic: Traffic): ServiceId | null {
  const found = SERVICES.find(
    (s) => s.protocol === traffic.protocol && s.port_start === traffic.port_start && s.port_end === traffic.port_end
  );
  return found?.id ?? null;
}

const GROUP = 'group:';
/** One end of a rule as the pages hold it: a range, or this for a group. */
export const groupEnd = (id: string) => `${GROUP}${id}`;
export const groupIdOf = (end: string): string | null => (end.startsWith(GROUP) ? end.slice(GROUP.length) : null);

export function sourceOf(rule: Partial<AclRule>): string {
  const group = rule.source_group_id ?? rule.source_group?.id;
  return group ? groupEnd(group) : rule.source_cidr || rule.src_cidr || ANY_CIDR;
}
export function destinationOf(rule: Partial<AclRule>): string {
  const group = rule.destination_group_id ?? rule.destination_group?.id;
  return group ? groupEnd(group) : rule.destination_cidr || rule.dst_cidr || ANY_CIDR;
}

/** A draft as the server takes it. */
export function toRule({ source_cidr, destination_cidr, ...rest }: RuleDraft): Partial<AclRule> {
  const [from, to] = [groupIdOf(source_cidr), groupIdOf(destination_cidr)];
  return {
    ...rest,
    ...(from ? { source_group_id: from } : { source_cidr: source_cidr.trim() }),
    ...(to ? { destination_group_id: to } : { destination_cidr: destination_cidr.trim() })
  };
}

/** "100.64.1.5/32" and "100.64.1.5" are the same single address. */
export function singleAddress(cidr: string): string | null {
  const [address, bits] = cidr.trim().split('/');
  if (!address || (bits !== undefined && bits !== '32')) return null;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(address) ? address : null;
}

/** An IPv4 address, with or without a prefix length: what a rule end may hold. */
export function isAddressRange(text: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(text.trim());
  if (!match) return false;
  return match.slice(1, 5).every((octet) => Number(octet) <= 255) && Number(match[5] ?? 32) <= 32;
}

export const deviceName = (node: MeshNode) => node.name || node.hostname || node.id;

/** The device a rule end names, when it names exactly one that still exists. */
export function deviceAt(cidr: string, nodes: readonly MeshNode[]): MeshNode | null {
  const address = singleAddress(cidr);
  return address ? (nodes.find((n) => n.overlay_ipv4 === address) ?? null) : null;
}

/** Devices a rule can name: they have an address in the network. By name, as a person looks for them. */
/** Without the passes of visitors: what they open is said when they are made. */
export function pickableDevices(nodes: readonly MeshNode[]): MeshNode[] {
  return nodes
    .filter((n) => n.overlay_ipv4 && !n.pass_ends_at)
    .sort((a, b) => deviceName(a).localeCompare(deviceName(b)));
}

export type NamedGroup = { id: string; name: string; follows?: string | null };

export type RuleDraft = Required<
  Pick<AclRule, 'priority' | 'source_cidr' | 'destination_cidr' | 'port_start' | 'port_end' | 'description' | 'enabled'>
> & { protocol: Protocol; action: 'ACCEPT' | 'DROP' };

/** Where "everything else stays as it is" goes: after any rule written by hand. */
export const KEEP_OPEN_PRIORITY = 60_000;
const FIRST_PRIORITY = 10_000;
/** What the server takes in one save. */
export const MAX_PLAN = 200;

export interface ProtectionInput {
  target: MeshNode;
  allowed: readonly MeshNode[];
  services: readonly Traffic[];
  /** The rules as listed, the disabled ones included. */
  rules: readonly AclRule[];
  defaultPolicy: 'open' | 'deny';
  /** The words stored with each rule, so the list explains itself later. */
  describe: (kind: 'allow' | 'block' | 'keepOpen', from?: MeshNode) => string;
}

/**
 * The rules that close one device to everybody except the devices and services chosen, and
 * change nothing else.
 *
 * An open network turns into an allow-list with its first ACCEPT rule, so on a network that
 * is still open the plan ends with a rule that keeps the other devices as they were. The new
 * rules go before every rule there is: an older "everyone may reach everything" would
 * otherwise be read first. Null when there is no order number left before or after the others.
 */
export function planProtection(input: ProtectionInput): RuleDraft[] | null {
  const { target, allowed, services, rules, defaultPolicy, describe } = input;
  const active = rules.filter((r) => r.enabled !== false);
  const accepts = active.some((r) => String(r.action).toUpperCase() === 'ACCEPT');
  const stillOpen = defaultPolicy === 'open' && !accepts;

  const orders = rules.map((r) => r.priority ?? 100);
  const first = Math.min(FIRST_PRIORITY + 2, ...orders) - 2;
  // After the last rule too: what somebody blocked by hand stays blocked.
  const last = Math.max(KEEP_OPEN_PRIORITY, ...orders.map((order) => order + 1));
  if (first < 1 || (stillOpen && last > LAST_PORT)) return null;

  const destination_cidr = `${target.overlay_ipv4}/32`;
  const plan: RuleDraft[] = allowed.flatMap((from) =>
    services.map((service) => ({
      priority: first,
      source_cidr: `${from.overlay_ipv4}/32`,
      destination_cidr,
      ...pickTraffic(service),
      action: 'ACCEPT' as const,
      description: describe('allow', from),
      enabled: true
    }))
  );
  const everything = pickTraffic(SERVICES[0]!);
  plan.push({
    priority: first + 1,
    source_cidr: MESH_CIDR,
    destination_cidr,
    ...everything,
    action: 'DROP',
    description: describe('block'),
    enabled: true
  });
  if (stillOpen) {
    plan.push({
      priority: last,
      // Overlay addresses only: a rule that reaches outside them is also a rule for what a
      // device opens through an internet exit, which this plan must not touch.
      source_cidr: MESH_CIDR,
      destination_cidr: MESH_CIDR,
      ...everything,
      action: 'ACCEPT',
      description: describe('keepOpen'),
      enabled: true
    });
  }
  return plan;
}

function pickTraffic({ protocol, port_start, port_end }: Traffic): Traffic {
  return { protocol, port_start, port_end };
}
