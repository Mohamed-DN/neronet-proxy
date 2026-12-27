import type { TFunction } from 'i18next';

import { ApiError } from './apiClient';
import { because, causeOf, tooMany } from './because';

/** What the server or the return page says, by its code. Everything else gets the words every page uses. */
const KNOWN = [
  'no_access',
  'address_taken',
  'deleted',
  'suspended',
  'removed',
  'new_key',
  'client_refused',
  'attempt_unknown',
  'attempt_expired',
  'try_again',
  'first_time',
  'not_enabled',
  'refused_there',
  'use_shared_sign_in',
  'blocked_there',
  'provider_session_over',
  'provider_unreachable',
  // Connecting an account.
  'local_sign_in_needed',
  'already_connected',
  'other_organization',
  'connected_elsewhere',
  'not_fresh',
  'not_connected',
  'no_other_way',
  // The connection.
  'bad_address',
  'bad_return_address',
  'keys_changed',
  'no_usable_key',
  'already_set_up',
  'other_provider',
  'people_without_password'
];

export const sharedCode = (problem: unknown): string | null =>
  typeof problem === 'string' ? problem : problem instanceof ApiError ? problem.code : null;

/** `failed` is the sentence for what did not happen, where the code says nothing. */
export function sharedProblem(problem: unknown, failed: string, t: TFunction<['signin', 'ui']>): string {
  const code = sharedCode(problem);
  if (code && KNOWN.includes(code)) return t(`signin:problem.${code}`);
  if (causeOf(problem) === 'many') return tooMany(problem);
  // Refused while signing in: "your session is over" would be the wrong words for it.
  if (problem instanceof ApiError && problem.status === 401) return t('signin:problem.try_again');
  return because(failed, problem);
}
