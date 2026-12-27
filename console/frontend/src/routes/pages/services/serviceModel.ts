import type { TFunction } from 'i18next';

import { SCREEN_PORT } from '../../../portal/serviceAddress';
import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import type { ServiceKind } from '../../../services/queries/services';

/** The port each kind of service usually answers on. `other` has none. */
export const USUAL_PORT: Record<ServiceKind, number | null> = {
  web: 80,
  web_secure: 443,
  files_smb: 445,
  files_nfs: 2049,
  desktop: SCREEN_PORT,
  ssh: 22,
  printer: 631,
  camera: 554,
  network: null,
  other: null
};

const HOUR = 60;
const DAY = 24 * HOUR;

/** The lengths offered for an access, in minutes. The keys are the words in the locale files. */
export const LENGTHS = { hour: HOUR, day: DAY, week: 7 * DAY, month: 30 * DAY } as const;
export type Length = keyof typeof LENGTHS;
export const LENGTH_KEYS = Object.keys(LENGTHS) as Length[];

/** The offered length that is exactly this long, to say "one day" rather than a number of minutes. */
export const lengthOf = (minutes: number): Length | null => LENGTH_KEYS.find((k) => LENGTHS[k] === minutes) ?? null;

/** A name as the first part of an address: "Nero FS" is nero-fs. The server does the same (utils/meshNames.js). */
export const labelOf = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 63);

const KNOWN_REFUSALS = [
  'invalid_dns_name',
  'reserved_dns_name',
  'dns_name_in_use',
  'dns_name_resting',
  'invalid_name',
  'invalid_port',
  'invalid_address',
  'invalid_folder',
  'no_home_network',
  'outside_home_network',
  'port_has_service',
  'port_has_decoy',
  'home_address_taken',
  'too_many_services',
  'too_many_grants',
  'no_such_group',
  'group_with_spaces',
  'own_device',
  'no_such_device',
  'no_such_person',
  'no_such_service',
  'no_such_access',
  'no_such_request',
  'already_asked',
  'too_many_requests',
  'network_not_offered',
  'network_has_service',
  'network_name_taken',
  'invalid_names',
  'no_range_left',
  'too_many_devices',
  'last_device',
  'other_place',
  'not_a_page',
  'no_door',
  'door_elsewhere',
  'private_ending',
  'not_a_door',
  'invalid_hours'
] as const;

/** Why a change was refused: the sentence for its code, or what can be said of any refusal. */
export function refusalText(t: TFunction<'services'>, error: unknown): string {
  const code = error instanceof ApiError ? error.code : null;
  const known = KNOWN_REFUSALS.find((one) => one === code);
  return known ? t(`errors.${known}`) : changeFailed(t('errors.failed'), error);
}
