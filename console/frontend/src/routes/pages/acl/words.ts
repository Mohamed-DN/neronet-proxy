import type { TFunction } from 'i18next';

import type { AclPortRange, MeshNode } from '../../../services/types';
import {
  ANY_CIDR,
  LAST_PORT,
  MESH_CIDR,
  deviceAt,
  deviceName,
  serviceOf,
  type Protocol,
  type Traffic
} from './ruleModel';

/** "Shared folders (SMB)", or "TCP 8000 to 8080" when no named service has these numbers. */
export function trafficWords(t: TFunction, traffic: Traffic): string {
  const service = serviceOf(traffic);
  if (service) return t(`services.${service}`);
  const { protocol, port_start, port_end } = traffic;
  const name = protocol === 'ALL' ? t('services.anyProtocol') : protocol;
  if (protocol === 'ICMP' || (port_start === 0 && port_end === LAST_PORT)) return name;
  return port_start === port_end
    ? t('services.onePort', { protocol: name, port: port_start })
    : t('services.portRange', { protocol: name, from: port_start, to: port_end });
}

/** The device's name, "All devices", or the address when it names something else. */
export function endWords(t: TFunction, cidr: string, nodes: readonly MeshNode[]): string {
  if (cidr === MESH_CIDR) return t('ends.allDevices');
  if (cidr === ANY_CIDR) return t('anyAddress');
  const device = deviceAt(cidr, nodes);
  return device ? deviceName(device) : cidr;
}

/** The ports a pair keeps, in a few words. TCP and UDP on the same port read once. */
export function openWords(t: TFunction, open: readonly AclPortRange[]): string {
  const words = open.map((range) =>
    trafficWords(t, {
      protocol: range.protocol as Protocol,
      port_start: range.start,
      port_end: range.protocol === 'ICMP' ? LAST_PORT : range.end
    })
  );
  const shown = [...new Set(words)];
  return shown.length > 3
    ? t('impact.andMore', { list: shown.slice(0, 3).join(', '), count: shown.length - 3 })
    : shown.join(', ');
}
