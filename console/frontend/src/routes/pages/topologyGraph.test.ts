import { describe, expect, it } from 'vitest';
import type { TopologyNode } from '../../services/types';
import { linkState, nodeKind, nodeState, searchNodes } from './topologyGraph';

function device(index: number, overrides: Partial<TopologyNode> = {}): TopologyNode {
  return {
    id: `fixture-${index}`,
    name: `Fixture ${index}`,
    role: 'CLIENT_ORIGIN',
    country: 'IT',
    overlay_ipv4: `100.64.0.${index + 1}`,
    is_healthy: true,
    is_quarantined: false,
    latency_ms: null,
    compartment_id: `community-${index % 3}`,
    compartment_name: `Community ${index % 3}`,
    is_ghost_vault: false,
    ...overrides
  };
}

describe('honest state', () => {
  const now = Date.parse('2026-11-11T10:00:00Z');

  it('tells gateways and exits from profile devices and ordinary devices', () => {
    expect(nodeKind(device(0, { role: 'EXIT_BRIDGE' }))).toBe('gateway');
    expect(nodeKind(device(0, { role: 'RELAY' }))).toBe('gateway');
    expect(nodeKind(device(0, { is_profile_gateway: true }))).toBe('gateway');
    expect(nodeKind(device(0, { device_kind: 'profile' }))).toBe('profile');
    expect(nodeKind(device(0, { role: 'HYBRID' }))).toBe('device');
    expect(nodeKind(device(0))).toBe('device');
  });

  it('separates isolated, switched off, struggling, working and unmeasured devices', () => {
    expect(nodeState(device(0, { is_quarantined: true, is_healthy: false }), now)).toBe('quarantined');
    expect(nodeState(device(0, { last_seen_at: '2026-11-11T09:40:00Z' }), now)).toBe('offline');
    expect(nodeState(device(0, { last_seen_at: '2026-11-11T09:59:30Z' }), now)).toBe('online');
    expect(nodeState(device(0, { is_healthy: false }), now)).toBe('degraded');
    // A static profile peer never reports in: that is unknown, not healthy and not off.
    expect(nodeState(device(0, { device_kind: 'profile', last_seen_at: null }), now)).toBe('unmeasured');
    expect(nodeState(device(0), now)).toBe('online');
  });

  it('reads measured transport only, never the configured mode', () => {
    const a = device(0),
      b = device(1);
    const states = [
      linkState({ source: a.id, target: b.id, is_visible: false }, a, b, now),
      linkState({ source: a.id, target: b.id }, { ...a, is_quarantined: true }, b, now),
      linkState({ source: a.id, target: b.id }, a, { ...b, last_seen_at: '2026-11-10T00:00:00Z' }, now),
      linkState({ source: a.id, target: b.id, transport: 'derp' }, a, b, now),
      linkState({ source: a.id, target: b.id, transport: 'relayed' }, a, b, now),
      linkState({ source: a.id, target: b.id, transport: 'direct' }, a, b, now),
      linkState({ source: a.id, target: b.id, mode: 'direct' }, a, b, now),
      linkState({ source: a.id, target: b.id, mode: 'derp' }, a, b, now)
    ];
    expect(states).toEqual([
      'blocked',
      'quarantined',
      'offline',
      'relayed',
      'relayed',
      'direct',
      'unmeasured',
      'unmeasured'
    ]);
  });
});

describe('reading the map at any size', () => {
  it('ranks search results by name first, then address, and caps the list', () => {
    const nodes = [
      device(0, { name: 'laptop-roma' }),
      device(1, { name: 'Roma gateway' }),
      device(2, { name: 'nas', overlay_ipv4: '100.64.9.9' }),
      ...Array.from({ length: 12 }, (_, k) => device(10 + k, { name: `roma-${k}` }))
    ];
    // Ties break on the lower-cased name by code point, so the order never depends on the browser locale.
    expect(searchNodes(nodes, 'roma', 3).map((node) => node.name)).toEqual(['Roma gateway', 'roma-0', 'roma-1']);
    expect(searchNodes(nodes, 'roma', 20).at(-1)!.name).toBe('laptop-roma');
    expect(searchNodes(nodes, 'Roma g').map((node) => node.name)).toEqual(['Roma gateway']);
    expect(searchNodes(nodes, '100.64.9').map((node) => node.name)).toEqual(['nas']);
    expect(searchNodes(nodes, '  ')).toEqual([]);
  });
});
