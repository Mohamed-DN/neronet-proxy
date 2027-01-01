import i18n from 'i18next';

import { ApiError } from './apiClient';

/** What was behind a failure, as far as the person can do something about it. The words are `why.*` in ui.json. */
export type Cause =
  | 'unreachable'
  | 'session'
  | 'forbidden'
  | 'gone'
  | 'changed'
  | 'refused'
  | 'many'
  | 'fault'
  | 'page';

/** By the status alone: the server's own sentences are English, and written for programs. */
export function causeOf(error: unknown): Cause {
  // What `fetch` throws when nobody answers, where a page sends something without the client.
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) return 'unreachable';
  const status = (error as { status?: unknown } | null | undefined)?.status;
  // The browser's own failures, and anything a page got wrong by itself.
  if (typeof status !== 'number') return 'page';
  if (status === 0) return 'unreachable';
  if (status === 401) return 'session';
  if (status === 403) return 'forbidden';
  // One answer for "never was", "no longer is" and "belongs to somebody else": the server does not tell them
  // apart, on purpose, and neither do the words.
  if (status === 404 || status === 410) return 'gone';
  if (status === 409 || status === 412) return 'changed';
  if (status === 429) return 'many';
  return status >= 500 ? 'fault' : 'refused';
}

/** Whether the server may have done what was asked all the same: nothing, or nothing readable, came back. */
export function answerLost(error: unknown): boolean {
  if (causeOf(error) === 'unreachable') return true;
  const { status, code } = (error ?? {}) as { status?: number; code?: string | null };
  // A body that cannot be read after a yes, or whatever stands in front of the server giving up on it.
  return status !== undefined && ((status >= 200 && status < 300) || ((status === 502 || status === 504) && !code));
}

/** The server looked at the password that went with the request and said no. */
export const refusedSecret = (error: unknown): boolean =>
  error instanceof ApiError && [400, 401, 403].includes(error.status);

/** Whether doing the same thing again can help: not when the answer would be the same. */
export const worthRetrying = (error: unknown): boolean => !['forbidden', 'session'].includes(causeOf(error));

/** "Too many tries" with the wait the server named (`retry_after_seconds`), in whole minutes. */
export function tooMany(error: unknown): string {
  const seconds = Number(
    (error as { details?: { retry_after_seconds?: unknown } } | null | undefined)?.details?.retry_after_seconds
  );
  return seconds > 0 ? i18n.t('ui:why.manyFor', { count: Math.ceil(seconds / 60) }) : i18n.t('ui:why.many');
}

/**
 * A failure in words: `what` did not happen (a whole sentence in the page's language), why, and what to do
 * next. Refusals with a code of their own keep the sentence written for them; this is for all the others.
 */
export function because(what: string, error: unknown): string {
  // The same refusal wherever something opens more than the tests of the rules allow.
  if (error instanceof ApiError && error.code === 'policy_tests_failed') return i18n.t('groups:change.tests');
  const cause = causeOf(error);
  return `${what} ${cause === 'many' ? tooMany(error) : i18n.t(`ui:why.${cause}`)}`.trim();
}

/** As `because`, for something that makes or changes: with the answer lost, "it was not made" may be false. */
export function changeFailed(what: string, error: unknown): string {
  return answerLost(error) ? i18n.t('ui:why.lost') : because(what, error);
}
