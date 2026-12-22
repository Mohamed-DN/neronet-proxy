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

export function trafficOf(rule: Partial<AclRule>): Traffic {
  return {
    protocol: (rule.protocol || rule.proto || 'ALL').toUpperCase() as Protocol,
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

export const sourceOf = (rule: Partial<AclRule>) => rule.source_cidr || rule.src_cidr || ANY_CIDR;
export const destinationOf = (rule: Partial<AclRule>) => rule.destination_cidr || rule.dst_cidr || ANY_CIDR;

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
export function pickableDevices(nodes: readonly MeshNode[]): MeshNode[] {
  return nodes.filter((n) => n.overlay_ipv4).sort((a, b) => deviceName(a).localeCompare(deviceName(b)));
}

export type RuleDraft = Required<
  Pick<AclRule, 'priority' | 'source_cidr' | 'destination_cidr' | 'port_start' | 'port_end' | 'description' | 'enabled'>
> & { protocol: Protocol; action: 'ACCEPT' | 'DROP' };

/** Where "everything else stays as it is" goes: after any rule written by hand. */
export const KEEP_OPEN_PRIORITY = 60_000;
const FIRST_PRIORITY = 10_000;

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
 * otherwise be read first. Null when there is no order number left in front of the others.
 */
export function planProtection(input: ProtectionInput): RuleDraft[] | null {
  const { target, allowed, services, rules, defaultPolicy, describe } = input;
  const active = rules.filter((r) => r.enabled !== false);
  const accepts = active.some((r) => String(r.action).toUpperCase() === 'ACCEPT');
  const stillOpen = defaultPolicy === 'open' && !accepts;

  const first = Math.min(FIRST_PRIORITY + 20, ...rules.map((r) => r.priority ?? 100)) - 20;
  if (first < 1) return null;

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
    priority: first + 10,
    source_cidr: MESH_CIDR,
    destination_cidr,
    ...everything,
    action: 'DROP',
    description: describe('block'),
    enabled: true
  });
  if (stillOpen) {
    plan.push({
      priority: KEEP_OPEN_PRIORITY,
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
