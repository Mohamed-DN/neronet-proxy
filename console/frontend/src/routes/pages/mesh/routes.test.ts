import { describe, expect, it } from 'vitest';
import type { TopologyLink, TopologyNode } from '../../../services/types';
import { isStopped, routesFrom } from './routes';

const NOW = Date.parse('2026-12-23T10:00:00Z');

const node = (id: string, over: Partial<TopologyNode> = {}): TopologyNode => ({
  id,
  name: id,
  role: 'CLIENT_ORIGIN',
  country: null,
  overlay_ipv4: null,
  is_healthy: true,
  is_quarantined: false,
  latency_ms: null,
  compartment_id: null,
  compartment_name: '',
  is_ghost_vault: false,
  ...over
});

function from(id: string, nodes: TopologyNode[], links: TopologyLink[]) {
  return routesFrom(id, new Map(nodes.map((item) => [item.id, item])), links, NOW).map((branch) => [
    branch.key,
    branch.stops.map((stop) => stop.node.id)
  ]);
}

describe('routesFrom: the lines that leave one device', () => {
  it('reads links from either end, sorts the stops by name and keeps other pairs out', () => {
    expect(
      from(
        'a',
        [node('a'), node('b'), node('c'), node('d')],
        [
          { source: 'c', target: 'a' },
          { source: 'a', target: 'b' },
          { source: 'c', target: 'd' }
        ]
      )
    ).toEqual([['unmeasured', ['b', 'c']]]);
  });

  it('puts a relayed path through its relay, and one branch for relays nobody named', () => {
    expect(
      from(
        'a',
        ['a', 'b', 'c', 'd'].map((id) => node(id)),
        [
          { source: 'a', target: 'b', transport: 'relayed', transport_relay_id: 'r1', relay_id: 'r9' },
          { source: 'a', target: 'c', transport: 'relayed', transport_relay_id: null, relay_id: 'r9' },
          { source: 'a', target: 'd', transport: null, relay_id: 'r9', mode: 'derp' }
        ]
      )
    ).toEqual([
      ['via:r1', ['b']],
      ['relayed', ['c']],
      // Only configured, never measured: not a path through a relay.
      ['unmeasured', ['d']]
    ]);
  });

  it('puts a profile device behind the gateway that serves it, except for that gateway itself', () => {
    const nodes = [
      node('a'),
      node('gw', { is_profile_gateway: true }),
      node('phone', { device_kind: 'profile', gateway_node_id: 'gw' })
    ];
    const links = [
      { source: 'a', target: 'phone' },
      { source: 'gw', target: 'phone' }
    ];
    expect(from('a', nodes, links)).toEqual([['via:gw', ['phone']]]);
    expect(from('gw', nodes, links)).toEqual([['unmeasured', ['phone']]]);
    expect(from('phone', nodes, links)).toEqual([
      ['via:gw', ['a']],
      ['unmeasured', ['gw']]
    ]);
  });

  it('keeps what is stopped last and never sends it through an interchange', () => {
    const nodes = [
      node('a'),
      node('gw'),
      node('phone', { device_kind: 'profile', gateway_node_id: 'gw' }),
      node('held', { is_quarantined: true }),
      node('off', { last_seen_at: '2026-12-23T08:00:00Z' })
    ];
    expect(
      from('a', nodes, [
        { source: 'a', target: 'phone', is_visible: false },
        { source: 'a', target: 'held' },
        { source: 'a', target: 'off' }
      ])
    ).toEqual([
      ['offline', ['off']],
      ['quarantined', ['held']],
      ['blocked', ['phone']]
    ]);
    expect(isStopped('blocked') && isStopped('quarantined')).toBe(true);
    expect(isStopped('offline') || isStopped('unmeasured')).toBe(false);
  });

  it('has nothing to draw for a device that is not there', () => {
    expect(from('gone', [node('a')], [])).toEqual([]);
  });
});
