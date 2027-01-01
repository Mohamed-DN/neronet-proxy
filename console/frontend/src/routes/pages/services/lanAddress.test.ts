import { describe, expect, it } from 'vitest';

import type { MeshNode } from '../../../services/types';
import { covers, lanAddressOf, waysTo } from './lanAddress';

describe('lanAddressOf', () => {
  it.each([
    ['https://192.168.7.60:8006', { host: '192.168.7.60', port: 8006, kind: 'web_secure' }],
    [' https://192.168.7.60:8006/#v1:0:18 ', { host: '192.168.7.60', port: 8006, kind: 'web_secure' }],
    ['192.168.7.60:8006', { host: '192.168.7.60', port: 8006, kind: 'web_secure' }],
    ['http://10.0.0.7', { host: '10.0.0.7', port: 80, kind: 'web' }],
    ['10.0.0.7:22', { host: '10.0.0.7', port: 22, kind: 'ssh' }],
    ['10.0.0.7:9999', { host: '10.0.0.7', port: 9999, kind: 'other' }],
    ['10.0.0.7', 'needsPort'],
    ['proxmox.internal:8006', 'badAddress'],
    ['https://192.168.7.300:8006', 'badAddress'],
    ['https://192.168.7.60:99999', 'badAddress'],
    ['https://192.168.7.60@evil.example', 'badAddress']
  ])('reads %s', (text, expected) => expect(lanAddressOf(text)).toEqual(expected));
});

describe('waysTo', () => {
  const node = (id: string, lan_networks?: string[]) => ({ id, lan_networks }) as unknown as MeshNode;

  it('knows which network has an address', () => {
    expect(covers('192.168.7.0/24', '192.168.7.60')).toBe(true);
    expect(covers('192.168.7.0/24', '192.168.2.150')).toBe(false);
    expect(covers('192.168.7.77/32', '192.168.7.60')).toBe(false);
    expect(covers('192.168.7.60/32', '192.168.7.60')).toBe(true);
    expect(covers('200.0.0.0/8', '200.1.2.3')).toBe(true);
  });

  it('offers the devices that were told so, those that are on first', () => {
    const nodes = [
      node('off', ['192.168.7.0/24']),
      node('none'),
      node('other', ['10.0.0.0/8']),
      node('on', ['192.168.7.60/32'])
    ];
    expect(waysTo(nodes, '192.168.7.60', (n) => n.id === 'on').map((n) => n.id)).toEqual(['on', 'off']);
  });
});
