import { describe, expect, it } from 'vitest';

import type { AclRule, MeshNode } from '../../../services/types';
import {
  KEEP_OPEN_PRIORITY,
  LAST_PORT,
  MESH_CIDR,
  SERVICES,
  deviceAt,
  isAddressRange,
  leavesTheMesh,
  planProtection,
  rulesOf,
  serviceOf,
  trafficOf,
  type ProtectionInput
} from './ruleModel';
import { newRule, problemOf } from './RuleForm';

const node = (id: string, overlay_ipv4: string): MeshNode => ({ id, name: id, overlay_ipv4 }) as MeshNode;
const nas = node('nas', '100.64.0.2');
const laptop = node('laptop', '100.64.0.3');
const phone = node('phone', '100.64.0.4');
const smb = SERVICES.find((s) => s.id === 'smb')!;
const ssh = SERVICES.find((s) => s.id === 'ssh')!;

const rule = (part: Partial<AclRule>) =>
  ({ id: 'r', priority: 100, action: 'ACCEPT', enabled: true, ...part }) as AclRule;

const plan = (part: Partial<ProtectionInput>) =>
  planProtection({
    target: nas,
    allowed: [laptop],
    services: [smb],
    rules: [],
    defaultPolicy: 'open',
    describe: (kind) => kind,
    ...part
  });

describe('planProtection', () => {
  it('allows the chosen pairs, blocks the rest, and keeps an open network open', () => {
    const rules = plan({ allowed: [laptop, phone], services: [smb, ssh] })!;
    expect(rules.map((r) => r.description)).toEqual(['allow', 'allow', 'allow', 'allow', 'block', 'keepOpen']);
    expect(rules[0]).toMatchObject({ source_cidr: '100.64.0.3/32', destination_cidr: '100.64.0.2/32', port_end: 445 });
    // An allow after the block would never be reached.
    const block = rules.find((r) => r.description === 'block')!;
    expect(rules.filter((r) => r.description === 'allow').every((r) => r.priority < block.priority)).toBe(true);
    const keepOpen = rules.at(-1)!;
    expect(keepOpen.priority).toBe(KEEP_OPEN_PRIORITY);
    // Not 0.0.0.0/0: that would also be a rule for what a device opens through an internet exit.
    expect([keepOpen.source_cidr, keepOpen.destination_cidr]).toEqual([MESH_CIDR, MESH_CIDR]);
  });

  it('opens nothing on a network that is already closed', () => {
    const closedByDefault = plan({ defaultPolicy: 'deny' })!;
    const closedByRule = plan({ rules: [rule({ priority: 500 })] })!;
    for (const rules of [closedByDefault, closedByRule])
      expect(rules.map((r) => r.description)).toEqual(['allow', 'block']);
  });

  it('a switched-off allow rule or a block rule does not close the network', () => {
    const off = plan({ rules: [rule({ enabled: false })] })!;
    const drop = plan({ rules: [rule({ action: 'DROP' })] })!;
    for (const rules of [off, drop]) expect(rules.at(-1)!.description).toBe('keepOpen');
  });

  it('goes before every rule there is, the switched-off ones too', () => {
    const rules = plan({ rules: [rule({ priority: 300 }), rule({ priority: 90, enabled: false })] })!;
    expect(Math.max(...rules.map((r) => r.priority))).toBeLessThan(90);
  });

  it('gives up when no order number is left before the first rule', () => {
    expect(plan({ rules: [rule({ priority: 2 })] })).toBeNull();
    expect(plan({ rules: [rule({ priority: 3 })] })).not.toBeNull();
  });

  it('with nobody allowed, only blocks', () => {
    expect(plan({ allowed: [], defaultPolicy: 'deny' })!.map((r) => r.action)).toEqual(['DROP']);
  });
});

describe('reading a rule', () => {
  it('names a device only for a single address', () => {
    expect(deviceAt('100.64.0.2/32', [nas])).toBe(nas);
    expect(deviceAt('100.64.0.2', [nas])).toBe(nas);
    expect(deviceAt('100.64.0.2/24', [nas])).toBeNull();
  });

  it('names a service only for exactly its range', () => {
    expect(serviceOf({ protocol: 'TCP', port_start: 445, port_end: 445 })).toBe('smb');
    expect(serviceOf({ protocol: 'UDP', port_start: 445, port_end: 445 })).toBeNull();
    expect(serviceOf({ protocol: 'TCP', port_start: 444, port_end: 445 })).toBeNull();
  });

  it.each([
    ['100.64.1.5', true],
    ['100.64.1.0/24', true],
    ['0.0.0.0/0', true],
    ['100.64.1.300', false],
    ['100.64.1.0/33', false],
    ['nas', false],
    ['', false]
  ])('%s is an address: %s', (text, expected) => expect(isAddressRange(text)).toBe(expected));
});

describe('rules around a plan', () => {
  it('keeps what was blocked by hand after the plan too', () => {
    const last = plan({ rules: [rule({ action: 'DROP', priority: 61_000 })] })!.at(-1)!;
    expect(last).toMatchObject({ action: 'ACCEPT', priority: 61_001 });
    expect(plan({ rules: [rule({ action: 'DROP', priority: LAST_PORT })] })).toBeNull();
  });

  it('leaves room for many protected devices before one rule', () => {
    let rules = [rule({ priority: 100 })];
    for (let i = 0; i < 40; i++) rules = [...rules, ...(plan({ rules })! as unknown as AclRule[])];
    expect(Math.min(...rules.map((r) => r.priority!))).toBe(20);
  });

  it('counts only the rules that decide in the organisation', () => {
    const [mine, theirs, platform] = [
      rule({ organization_id: 'a' }),
      rule({ organization_id: 'b' }),
      rule({ organization_id: null })
    ];
    expect(rulesOf('a', [mine!, theirs!, platform!])).toEqual([mine, platform]);
  });

  it('knows an address outside the network, and mends an ICMP rule with ports', () => {
    expect(['0.0.0.0/0', '100.0.0.0/8', '8.8.8.8', '100.128.0.1'].every(leavesTheMesh)).toBe(true);
    expect(['100.64.0.0/10', '100.127.1.5/32', '100.64.1.5', ''].some(leavesTheMesh)).toBe(false);
    expect(trafficOf(rule({ protocol: 'ICMP', port_start: 8080, port_end: 8080 }))).toMatchObject({
      port_start: 0,
      port_end: LAST_PORT
    });
  });
});

describe('a rule from one device to itself', () => {
  const between = (source_cidr: string, destination_cidr: string) =>
    problemOf({ ...newRule(100), source_cidr, destination_cidr });

  it('is refused, since no packet ever takes that way', () => {
    expect(between('100.64.10.1/32', '100.64.10.1/32')).toBe('same');
  });

  it('is not the same as a range that talks within itself', () => {
    expect(between('100.64.10.0/24', '100.64.10.0/24')).toBeNull();
  });
});
