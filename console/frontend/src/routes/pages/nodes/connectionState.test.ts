import { describe, expect, it } from 'vitest';

import i18n from '../../../i18n';
import '../../../i18n/allResources';
import type { MeshNode } from '../../../services/types';
import { STEPS, connectionReason, type ConnectionReason } from './connectionState';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const node = (part: Partial<MeshNode>) => ({ id: 'n', device_kind: 'mesh', ...part }) as MeshNode;
const gateway = (seconds: number) => node({ id: 'gw', is_profile_gateway: true, last_heartbeat: ago(seconds) });
const phone = (part: Partial<MeshNode> = {}) => node({ device_kind: 'profile', gateway_node_id: 'gw', ...part });

describe('connectionReason', () => {
  it.each<[string, MeshNode, MeshNode[], ConnectionReason]>([
    ['a server heard from now', node({ last_heartbeat: ago(5) }), [], 'connected'],
    ['a server gone quiet', node({ last_heartbeat: ago(600) }), [], 'agentStopped'],
    ['a server never heard from', node({}), [], 'agentNever'],
    ['a block wins over everything', node({ last_heartbeat: ago(5), is_quarantined: true }), [], 'blocked'],
    ['a phone with a fresh handshake', phone({ last_handshake_at: ago(60) }), [gateway(5)], 'connected'],
    ['a phone never connected', phone(), [gateway(5)], 'appNever'],
    ['a phone gone quiet', phone({ last_handshake_at: ago(900) }), [gateway(5)], 'appStopped'],
    ['a phone behind a dead gateway', phone({ last_handshake_at: ago(900) }), [gateway(600)], 'gatewayDown'],
    ['a phone with no gateway at all', phone({ gateway_node_id: null }), [node({ id: 'x' })], 'noGateway'],
    ['a phone while the list loads', phone(), [], 'appNever']
  ])('%s', (_, device, nodes, expected) => expect(connectionReason(device, nodes, NOW)).toBe(expected));

  it.each(['en', 'it'])('has a text for every reason and every step in %s', (lng) => {
    for (const [reason, steps] of Object.entries(STEPS)) {
      const has = (key: string) => i18n.exists(key, { ns: 'nodes', lng, fallbackLng: [] });
      expect(has(`connection.reason.${reason}`), reason).toBe(true);
      for (let i = 1; i <= steps; i += 1) expect(has(`connection.try.${reason}.${i}`), `${reason} ${i}`).toBe(true);
      expect(has(`connection.try.${reason}.${steps + 1}`), reason).toBe(false);
    }
  });
});
