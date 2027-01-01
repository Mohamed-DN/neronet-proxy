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

/** Why a change was refused: the sentence for its code, where services.json has one, or what can be said of any refusal. */
export function refusalText(t: TFunction<'services'>, error: unknown): string {
  const code = error instanceof ApiError ? error.code : null;
  const { networks } = ((error as ApiError | null)?.details ?? {}) as { networks?: string[] };
  if (code === 'outside_home_network' && networks)
    return t('errors.outside_allowed', { networks: networks.join(', ') });
  return (code && t(`errors.${code}`, '')) || changeFailed(t('errors.failed'), error);
}
