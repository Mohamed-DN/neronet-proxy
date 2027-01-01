import type { TFunction } from 'i18next';

import { ApiError } from './apiClient';
import { because, causeOf, tooMany } from './because';

export const sharedCode = (problem: unknown): string | null =>
  typeof problem === 'string' ? problem : problem instanceof ApiError ? problem.code : null;

/**
 * What the server or the return page says, by its code, also about a passkey: those with words of their own under
 * `problem` in signin.json. Everything else gets the words every page uses, after `failed`, which says what did not happen.
 */
export function sharedProblem(problem: unknown, failed: string, t: TFunction<['signin', 'ui']>): string {
  const code = sharedCode(problem);
  const known = code && t(`signin:problem.${code}`, '');
  if (known) return known;
  if (causeOf(problem) === 'many') return tooMany(problem);
  // Refused while signing in: "your session is over" would be the wrong words for it.
  if (problem instanceof ApiError && problem.status === 401) return t('signin:problem.try_again');
  return because(failed, problem);
}
