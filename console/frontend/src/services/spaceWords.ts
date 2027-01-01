import type { TFunction } from 'i18next';

import type { Platform } from '../portal/platform';
import { shareAddress } from '../portal/serviceAddress';
import { formatBytes } from '../i18n/format';
import { ApiError } from './apiClient';
import { changeFailed } from './because';
import type { MySpace, SpaceOffer } from './queries/spaces';

const GB = 1000 ** 3;

/** What people type to open a space, in the form their computer takes. */
export const spaceAddress = ({ host, name }: Pick<MySpace, 'host' | 'name'>, platform: Platform | null): string =>
  shareAddress(host ?? '', name, platform);

export const spaceSize = (language: string, gib: number): string => formatBytes(language, gib * GB, 0) ?? '';

export const usedOf = (
  t: TFunction<'spaces'>,
  language: string,
  { used_bytes, size_gib }: Pick<MySpace, 'used_bytes' | 'size_gib'>
): string => {
  const size = spaceSize(language, size_gib);
  return used_bytes === null ? size : t('used', { used: formatBytes(language, used_bytes), size });
};

/** The name and size as the server takes them. */
export const NAME = /^[a-z][a-z0-9-]{0,18}[a-z0-9]$/;
export const wholeGib = (text: string, max: number): number | null => {
  const value = Number(text);
  return /^\d+$/.test(text.trim()) && value >= 1 && value <= max ? value : null;
};

/** The largest space this person gets here without a yes, in GB: what they were given, less what they have. */
export function freeGib(
  { id, free_spaces = 0, free_gib = 0, max_gib }: SpaceOffer,
  spaces: readonly MySpace[]
): number {
  // As the server counts (FileSpaces.isFree): a closed space keeps its room, one that waits for an answer has none.
  const held = spaces.filter((s) => s.provider_id === id && /^(making|open|closing|closed)$/.test(s.status));
  if (held.length >= free_spaces) return 0;
  return Math.max(0, Math.min(max_gib, free_gib - held.reduce((sum, s) => sum + s.size_gib, 0)));
}

/** The name to begin with. The one of an administrator often means something else to a file server. */
export const nameFor = (label: string): string =>
  (/^(admin|administrator|root|operator|staff|guest|backup)$/.test(label) ? `${label}-files` : label).slice(0, 20);

const KNOWN = [
  'name_taken',
  'invalid_name',
  'too_many_requests',
  'too_large',
  'already_answered',
  'not_open',
  'person_gone',
  'invalid_host',
  'no_such_service',
  'password_used',
  'password_no_answer'
] as const;

/** Why something was refused: the sentence for its code, or what can be said of any refusal. */
export function spaceRefusal(t: TFunction<'spaces'>, error: unknown): string {
  const code = error instanceof ApiError ? error.code : null;
  const known = KNOWN.find((one) => one === code);
  if (known) return t(`errors.${known}`);
  return code?.startsWith('password_') ? t('errors.password_failed') : changeFailed(t('errors.failed'), error);
}

const FAILURES = {
  name_taken: 'name',
  name_closed: 'name',
  space_exists: 'name',
  bad_name: 'name',
  total_reached: 'full',
  too_many_spaces: 'full'
} as const;

/** What the file server gave as its reason. */
export const failureText = (t: TFunction<'spaces'>, code: string | null): string =>
  code === 'no_answer' ? t('failure.away') : t(`failure.${FAILURES[code as keyof typeof FAILURES] ?? 'other'}`);
