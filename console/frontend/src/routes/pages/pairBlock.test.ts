import { describe, expect, it } from 'vitest';

import type { AclRule } from '../../services/types';
import { pairBlocks, planPairBlock } from './pairBlock';

const A = '100.64.0.1';
const B = '100.64.0.2';
const rule = (id: string, rest: Partial<AclRule>) =>
  ({ id, action: 'DROP', protocol: 'ALL', source_cidr: `${A}/32`, destination_cidr: `${B}/32`, ...rest }) as AclRule;

describe('planPairBlock', () => {
  it('stops each direction, before every rule that allows, the disabled ones too', () => {
    const plan = planPairBlock(A, B, [
      rule('allow', { action: 'ACCEPT', priority: 40 }),
      rule('off', { action: 'ACCEPT', priority: 8, enabled: false }),
      rule('drop', { priority: 1 })
    ]);
    expect(plan?.map((r) => [r.source_cidr, r.destination_cidr, r.action, r.priority])).toEqual([
      [`${A}/32`, `${B}/32`, 'DROP', 7],
      [`${B}/32`, `${A}/32`, 'DROP', 7]
    ]);
  });

  it('keeps its usual place when no allowing rule comes that early', () => {
    expect(planPairBlock(A, B, [])?.[0]?.priority).toBe(50);
    expect(planPairBlock(A, B, [rule('allow', { action: 'ACCEPT', priority: 9998 })])?.[0]?.priority).toBe(50);
  });

  it('has no plan when a rule that allows is already first', () => {
    expect(planPairBlock(A, B, [rule('allow', { action: 'ACCEPT', priority: 1 })])).toBeNull();
    expect(planPairBlock(A, B, [rule('allow', { action: 'ACCEPT', priority: 2 })])?.[0]?.priority).toBe(1);
  });
});

describe('pairBlocks', () => {
  it('finds the rules in force that stop everything between the two, in either direction', () => {
    const found = pairBlocks(A, B, [
      rule('ab', {}),
      rule('ba', { source_cidr: B, destination_cidr: A, port_start: 0, port_end: 65535 }),
      rule('off', { enabled: false }),
      rule('one-port', { protocol: 'TCP', port_start: 22, port_end: 22 }),
      rule('ping', { protocol: 'ICMP' }),
      rule('allow', { action: 'ACCEPT' }),
      rule('range', { source_cidr: `${A}/24` }),
      rule('other', { destination_cidr: '100.64.0.9/32' })
    ]);
    expect(found.map((r) => r.id)).toEqual(['ab', 'ba']);
  });

  it('leaves a rule written by hand when a block from the map is there to undo', () => {
    const found = pairBlocks(A, B, [
      rule('by-hand', { description: 'printer stays out' }),
      rule('ab', { description: 'mesh-canvas-cut' }),
      rule('ba', { description: 'mesh-canvas-cut', source_cidr: `${B}/32`, destination_cidr: `${A}/32` })
    ]);
    expect(found.map((r) => r.id)).toEqual(['ab', 'ba']);
  });
});
