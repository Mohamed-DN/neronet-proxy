import { describe, expect, it } from 'vitest';

import type { NewPass } from '../../../services/queries/passes';
import { endsOffered, minutesTo, passConfig } from './passModel';

/** A Wednesday, by the clock of whoever sits there. */
const NOON = new Date(2026, 11, 30, 12, 0);
const chosen = (end: Parameters<typeof minutesTo>[0]['end'], own = '') => minutesTo({ end, own }, NOON);

describe('the end of a pass', () => {
  it('counts to midnight by the clock of the browser', () => {
    expect(chosen('hours')).toBe(180);
    expect(chosen('today')).toBe(12 * 60);
    expect(chosen('tomorrow')).toBe(36 * 60);
    expect(chosen('weekend')).toBe((12 + 4 * 24) * 60);
    expect(chosen('week')).toBe(7 * 24 * 60);
  });

  it('takes a date of one’s own only where the server does', () => {
    expect(chosen('own', '2026-12-30T12:15')).toBe(15);
    expect(chosen('own', '2026-12-30T12:14')).toBeNull();
    expect(chosen('own', '2026-12-29T12:00')).toBeNull();
    expect(chosen('own', '2027-01-29T12:00')).toBe(30 * 24 * 60);
    expect(chosen('own', '2027-01-29T12:01')).toBeNull();
    expect(chosen('own')).toBeNull();
  });

  it('offers no end that is over, and the weekend only before it', () => {
    expect(endsOffered(NOON)).toEqual(['hours', 'today', 'tomorrow', 'weekend', 'week', 'own']);
    expect(endsOffered(new Date(2026, 11, 30, 23, 50))).not.toContain('today');
    expect(endsOffered(new Date(2027, 0, 2, 12))).not.toContain('weekend');
    expect(endsOffered(new Date(2027, 0, 3, 12))).not.toContain('weekend');
  });
});

it('writes a profile without a DNS line and without notes of ours', () => {
  const made: NewPass = {
    pass: { id: 'p-1', name: 'Plumber', ends_at: '', created_by: null, services: [] },
    profile: {
      address: '100.64.0.9/32',
      server_public_key: 'SERVER',
      endpoint: 'vpn.example.org:51820',
      allowed_ips: ['100.64.0.2/32', '100.64.0.3/32']
    },
    open: []
  };
  expect(passConfig({ privateKey: 'PRIVATE', presharedKey: 'SHARED' }, made)).toBe(
    [
      '[Interface]',
      'PrivateKey = PRIVATE',
      'Address = 100.64.0.9/32',
      '',
      '[Peer]',
      'PublicKey = SERVER',
      'PresharedKey = SHARED',
      'Endpoint = vpn.example.org:51820',
      'AllowedIPs = 100.64.0.2/32, 100.64.0.3/32',
      'PersistentKeepalive = 25',
      ''
    ].join('\n')
  );
});
