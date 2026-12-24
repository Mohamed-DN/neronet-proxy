import { describe, expect, it } from 'vitest';

import { buildAppleProfile, wifiNames, type AppleProfile } from './appleProfile';

const profile: AppleProfile = {
  platform: 'ios',
  deviceId: 'dev-1',
  title: 'NeroNet: Anna <&> phone\u0007',
  tunnel: 'anna-phone',
  endpoint: 'gw.example.net:51820',
  config: '# NeroNet-Profile: 1\n[Interface]\nPrivateKey = P+/=\n',
  homeWifi: ['Casa & "Rossi"', "L'altra"]
};

/** What a device reads: dictionaries, arrays, strings and whole numbers. */
function read(node: Element): unknown {
  const inner = Array.from(node.children);
  if (node.tagName === 'array') return inner.map(read);
  if (node.tagName === 'integer') return Number(node.textContent);
  if (node.tagName === 'string') return node.textContent;
  return Object.fromEntries(
    inner.flatMap((child, i) => (child.tagName === 'key' ? [[child.textContent, read(inner[i + 1] as Element)]] : []))
  );
}

function parse(change: Partial<AppleProfile> = {}): any {
  const doc = new DOMParser().parseFromString(buildAppleProfile({ ...profile, ...change }), 'application/xml');
  expect(doc.querySelector('parsererror')).toBeNull();
  return read(doc.documentElement.firstElementChild as Element);
}

describe('buildAppleProfile', () => {
  it('holds the tunnel as the WireGuard app reads it', () => {
    const root = parse();
    expect(root).toMatchObject({
      PayloadType: 'Configuration',
      PayloadVersion: 1,
      PayloadDisplayName: 'NeroNet: Anna <&> phone',
      PayloadIdentifier: 'net.neronet.device.dev-1'
    });
    const [vpn] = root.PayloadContent;
    expect(vpn).toMatchObject({
      PayloadType: 'com.apple.vpn.managed',
      PayloadVersion: 1,
      UserDefinedName: 'anna-phone',
      VPNType: 'VPN',
      VPNSubType: 'com.wireguard.ios',
      VendorConfig: { WgQuickConfig: profile.config },
      VPN: { RemoteAddress: 'gw.example.net:51820', AuthenticationMethod: 'Password', OnDemandEnabled: 1 }
    });
    const ids = [root.PayloadUUID, vpn.PayloadUUID, parse().PayloadUUID];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  });

  it('stays off on the Wi-Fi at home and comes on everywhere else', () => {
    const rules = (change?: Partial<AppleProfile>) => parse(change).PayloadContent[0].VPN.OnDemandRules;
    const wifi = [
      { Action: 'Disconnect', InterfaceTypeMatch: 'WiFi', SSIDMatch: profile.homeWifi },
      { Action: 'Connect', InterfaceTypeMatch: 'WiFi' }
    ];
    expect(rules()).toEqual([...wifi, { Action: 'Connect', InterfaceTypeMatch: 'Cellular' }]);
    expect(rules({ platform: 'macos' })).toEqual([...wifi, { Action: 'Connect', InterfaceTypeMatch: 'Ethernet' }]);
    expect(rules({ homeWifi: [] })).toEqual([{ Action: 'Connect' }]);
  });
});

it('wifiNames takes one name from each line', () => {
  expect(wifiNames(' Casa Rossi \r\n\ncasa rossi\nCasa Rossi\n')).toEqual(['Casa Rossi', 'casa rossi']);
  expect(wifiNames('  \n')).toEqual([]);
});

it('wifiNames has a name also as it was before the keyboard changed its signs', () => {
  expect(wifiNames('Anna\u2019s \u201cloft\u201d\u2014up\nCasa')).toEqual([
    'Anna\u2019s \u201cloft\u201d\u2014up',
    `Anna's "loft"--up`,
    'Casa'
  ]);
});
