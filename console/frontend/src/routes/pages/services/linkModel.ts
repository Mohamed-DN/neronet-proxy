import type { TFunction } from 'i18next';

import { DropCryptoUnavailable } from '../../../drop/dropCrypto';
import { ApiError } from '../../../services/apiClient';
import { changeFailed } from '../../../services/because';
import type { Links, PageLink } from '../../../services/queries/links';

type T = TFunction<['links', 'portal']>;

/** Why there are no links at all now, as the server says it. */
const REASONS = [
  'signed_list',
  'no_door',
  'no_entrance',
  'same_machine',
  'old_program',
  'foreign_certificates',
  'records_unread',
  'no_certificate'
] as const;
const REFUSALS = [
  ...REASONS,
  'dns_silent',
  'not_a_page',
  'too_many_links',
  'too_many_links_for_service',
  'invalid_minutes',
  'no_such_service',
  'no_such_link',
  'not_an_entrance'
] as const;
/** What keeps the chosen device from being the link gateway. */
const UNFIT = ['blocked', 'gateway', 'no_address'] as const;
/** Pages that never have a link. */
const NEVER = ['files', 'console', 'sign_in', 'manages', 'kind'] as const;

/** Where the next step for a reason is done, by the id of its card on the page of the services. */
export const ENTRANCE_CARD = 'entrance';
export const DOOR_CARD = 'door';
export const placeOf = (reason: string | undefined): typeof ENTRANCE_CARD | typeof DOOR_CARD | null =>
  reason === 'no_entrance' || reason === 'same_machine'
    ? ENTRANCE_CARD
    : ['no_door', 'foreign_certificates', 'records_unread', 'no_certificate'].includes(reason ?? '')
      ? DOOR_CARD
      : null;

/** The reason in words, with the next step. An entrance that is chosen and cannot be one now is not "none chosen". */
export function reasonText(t: T, { reason, entrance }: Pick<Links, 'reason' | 'entrance'>): string {
  if (reason === 'no_entrance' && entrance) {
    return t(`reason.unfit.${UNFIT.find((one) => one === entrance.unfit) ?? 'other'}`);
  }
  return t(`reason.${REASONS.find((one) => one === reason) ?? 'other'}`);
}

export function refusalText(t: T, error: unknown): string {
  if (error instanceof DropCryptoUnavailable) return t('add.error.noCrypto', { ns: 'portal' });
  const { code, details } = error instanceof ApiError ? error : { code: null, details: null };
  if (code === 'not_for_a_link') {
    const { why } = (details ?? {}) as { why?: string };
    return t(`never.${NEVER.find((one) => one === why) ?? 'kind'}`);
  }
  const reason = REASONS.find((one) => one === code);
  if (reason) return t(`reason.${reason}`);
  const known = REFUSALS.find((one) => one === code);
  return known
    ? t(`error.${known as Exclude<typeof known, (typeof REASONS)[number]>}`)
    : changeFailed(t('failed'), error);
}

/** Why a running link opens nothing now, or null while it does. */
export function troubleOf(t: T, link: PageLink, links: Links): string | null {
  if (links.entrance?.online === false) return t('entrance.away');
  if (link.open) return null;
  return links.reason ? reasonText(t, links) : t('closedByRule');
}

/** Whoever opened a link of this page has found its name: the address record is there. */
export const nameIsKnown = (links: Links | undefined, name: string): boolean =>
  Boolean(links?.links.some((link) => link.name === name && link.last_used_at));
