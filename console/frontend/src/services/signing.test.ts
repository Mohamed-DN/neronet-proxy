import { afterEach, describe, expect, it } from 'vitest';

import { signerAddress, takeSignedList } from './signing';

const decode = (text: string) =>
  JSON.parse(
    new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)))
  );
const encode = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('the way to neronet-sign', () => {
  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
  });

  it('takes the list there and the signed one back, once', () => {
    window.history.replaceState(null, '', '/settings');
    const address = new URL(signerAddress({ devices: [{ name: 'Telefono di Zoë' }] }) ?? '');
    expect(address.origin).toBe('http://127.0.0.1:7643');
    expect(address.search).toBe('');
    const { back, list } = decode(address.hash.slice(1));
    expect(list.devices[0].name).toBe('Telefono di Zoë');
    const to = new URL(back);
    expect(to.pathname).toBe('/settings');

    window.history.replaceState(null, '', `${to.pathname}${to.search}#signed-list=${encode('{"a":1}')}`);
    expect(takeSignedList()).toBe('{"a":1}');
    expect(window.location.href).toMatch(/\/settings$/);
    window.history.replaceState(null, '', `${to.pathname}${to.search}#signed-list=${encode('{"a":1}')}`);
    expect(takeSignedList()).toBeNull();
  });

  it('takes nothing that a link from elsewhere brings', () => {
    signerAddress({ devices: [] });
    window.history.replaceState(null, '', `/settings?signing=guess#signed-list=${encode('{}')}`);
    expect(takeSignedList()).toBeNull();
    window.history.replaceState(null, '', `/settings#signed-list=${encode('{}')}`);
    expect(takeSignedList()).toBeNull();
  });

  it('says when a list is too long for an address', () => {
    expect(signerAddress('x'.repeat(1_000_000))).toBeNull();
  });
});
