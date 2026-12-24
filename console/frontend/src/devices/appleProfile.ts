/**
 * An Apple configuration profile (.mobileconfig) with a WireGuard profile in it (ADR 0068).
 *
 * It says what a .conf cannot: when the tunnel comes up by itself. Pure, like wgConfig.ts, and made in the browser for the
 * same reason: it holds the private key.
 */

export interface AppleProfile {
  platform: 'ios' | 'macos';
  /** The same id gives the same identifier, so a profile that is installed again takes the place of the first. */
  deviceId: string;
  /** What Settings calls it. */
  title: string;
  /** The name of the tunnel in the WireGuard app. */
  tunnel: string;
  /** host:port of the gateway. */
  endpoint: string;
  /** The text of the .conf. */
  config: string;
  /** The names of the Wi-Fi networks where the tunnel stays off. None: it is always on. */
  homeWifi: string[];
}

type Plist = string | number | Plist[] | { [key: string]: Plist };

const xml = (text: string) =>
  text
    // XML has no way to write these, and one would make the whole file unreadable.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

function plist(value: Plist): string {
  if (typeof value === 'number') return `<integer>${value}</integer>`;
  if (typeof value === 'string') return `<string>${xml(value)}</string>`;
  if (Array.isArray(value)) return `<array>\n${value.map(plist).join('\n')}\n</array>`;
  const entries = Object.entries(value).map(([key, inner]) => `<key>${key}</key>\n${plist(inner)}`);
  return `<dict>\n${entries.join('\n')}\n</dict>`;
}

/** crypto.randomUUID is missing in Safari before 15.4. */
function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] as number) & 15) | 64;
  b[8] = ((b[8] as number) & 63) | 128;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-').toUpperCase();
}

/**
 * The first rule that fits the network decides. They are the rules that the WireGuard app writes for "except these
 * networks", so its own screen shows them and can change them.
 */
function rules({ platform, homeWifi }: AppleProfile): Plist[] {
  if (homeWifi.length === 0) return [{ Action: 'Connect' }];
  return [
    { Action: 'Disconnect', InterfaceTypeMatch: 'WiFi', SSIDMatch: homeWifi },
    { Action: 'Connect', InterfaceTypeMatch: 'WiFi' },
    { Action: 'Connect', InterfaceTypeMatch: platform === 'ios' ? 'Cellular' : 'Ethernet' }
  ];
}

export function buildAppleProfile(profile: AppleProfile): string {
  const id = `net.neronet.device.${profile.deviceId}`;
  const root = {
    PayloadDisplayName: profile.title,
    PayloadType: 'Configuration',
    PayloadVersion: 1,
    PayloadIdentifier: id,
    PayloadUUID: uuid(),
    PayloadContent: [
      {
        PayloadDisplayName: 'VPN',
        PayloadType: 'com.apple.vpn.managed',
        PayloadVersion: 1,
        PayloadIdentifier: `${id}.tunnel`,
        PayloadUUID: uuid(),
        UserDefinedName: profile.tunnel,
        VPNType: 'VPN',
        VPNSubType: `com.wireguard.${profile.platform}`,
        VendorConfig: { WgQuickConfig: profile.config },
        VPN: {
          RemoteAddress: profile.endpoint,
          AuthenticationMethod: 'Password',
          OnDemandEnabled: 1,
          OnDemandRules: rules(profile)
        }
      }
    ]
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    plist(root),
    '</plist>',
    ''
  ].join('\n');
}

/** What an iPhone keyboard puts in place of the plain signs. */
const plain = (name: string) =>
  name
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2014/g, '--');

/**
 * The names a person typed, one on each line. Every character matters to the device, so a name with signs that the keyboard
 * may have changed is there in both ways.
 */
export function wifiNames(text: string): string[] {
  const typed = text.split('\n').map((line) => line.trim());
  return [...new Set(typed.flatMap((name) => [name, plain(name)]))].filter(Boolean);
}
