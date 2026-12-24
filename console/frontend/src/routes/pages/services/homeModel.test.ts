import { describe, expect, it } from 'vitest';

import { mappedAddress, readable } from './homeModel';

describe('addresses of a whole home', () => {
  it('are written the way a person reads them while the last numbers stay the same', () => {
    expect(readable('192.168.1.0/24', '100.112.1.0/24')).toEqual({ network: '192.168.1.x', mapped: '100.112.1.x' });
    expect(readable('10.0.0.0/16', '100.113.0.0/16')).toEqual({ network: '10.0.x.x', mapped: '100.113.x.x' });
    expect(readable('192.168.1.0/24', '100.112.7.0/24')).toEqual({
      network: '192.168.1.0/24',
      mapped: '100.112.7.0/24'
    });
  });

  it('are translated one by one', () => {
    const home = { lan_network: '192.168.1.0/24', mapped_network: '100.115.1.0/24' };
    expect(mappedAddress(home, '192.168.1.254')).toBe('100.115.1.254');
  });
});
