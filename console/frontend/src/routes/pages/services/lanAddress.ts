import type { ServiceKind } from '../../../services/queries/services';
import type { MeshNode } from '../../../services/types';

export interface LanAddress {
  host: string;
  port: number;
  kind: ServiceKind;
}

const KINDS: Record<number, ServiceKind> = {
  22: 'ssh',
  80: 'web',
  443: 'web_secure',
  445: 'files_smb',
  554: 'camera',
  631: 'printer',
  3389: 'desktop',
  // Without "https://" in front, the pages that are known to speak only that.
  8006: 'web_secure',
  8443: 'web_secure',
  9443: 'web_secure'
};
const SCHEMES: Record<string, { kind: ServiceKind; port: number }> = {
  http: { kind: 'web', port: 80 },
  https: { kind: 'web_secure', port: 443 }
};

const number = (host: string) => host.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);

/** An address as it stands in the browser at home, or what is wrong with it. */
export function lanAddressOf(text: string): LanAddress | 'badAddress' | 'needsPort' {
  const match = /^(?:(https?):\/\/)?(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?(?:[/?#].*)?$/i.exec(text.trim());
  const host = match?.[2];
  if (!match || !host || host.split('.').some((part) => Number(part) > 255)) return 'badAddress';
  const scheme = match[1] ? SCHEMES[match[1].toLowerCase()] : undefined;
  const port = match[3] ? Number(match[3]) : scheme?.port;
  if (!port) return 'needsPort';
  if (port > 65_535) return 'badAddress';
  return { host, port, kind: scheme?.kind ?? KINDS[port] ?? 'other' };
}

/** Whether a network that a device was told it may open has this address. The server judges it again. */
export function covers(network: string, host: string): boolean {
  const [base = '', bits] = network.split('/');
  const size = 2 ** (32 - Number(bits ?? 32));
  return Math.floor(number(base) / size) === Math.floor(number(host) / size);
}

/** The devices that may open it, those that answer now first. */
export const waysTo = (nodes: readonly MeshNode[], host: string, isOn: (node: MeshNode) => boolean): MeshNode[] =>
  nodes
    .filter((node) => node.lan_networks?.some((network) => covers(network, host)))
    .sort((a, b) => Number(isOn(b)) - Number(isOn(a)));
