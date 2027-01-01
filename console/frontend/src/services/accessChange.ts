import { ApiError } from './apiClient';

interface Uses {
  services: Array<{ id: string; name: string }>;
  rules: Array<{ id: string; description: string | null; action: string }>;
  /** And something that whoever asks may not know of. */
  unseen: boolean;
}

/** What a change of somebody's role opens and closes, and the mark that says yes to exactly that (ADR 0106). */
export interface AccessChange {
  opens: Uses;
  closes: Uses;
  mark: string;
}

const NOT_AGREED = 'not_agreed';
/** Whoever was asked said no: nothing happened, and no page has to call it a failure. */
export const wasDeclined = (error: unknown): boolean => error instanceof ApiError && error.code === NOT_AGREED;

type Ask = (change: AccessChange) => Promise<boolean>;
let ask: Ask | null = null;
/** One question at a time: a second one waits for the answer to the first. */
let before: Promise<unknown> = Promise.resolve();
/** The dialog that asks, while it is there (components/AccessChangeDialog). */
export function askWith(next: Ask | null) {
  ask = next;
}

/**
 * Sends a change of a role or of an account. Where the server answers that it opens or closes something, that is shown first,
 * and sent again with the yes to it; something else meanwhile is shown anew.
 */
export async function agreeing<T>(send: (agreed?: { agreed: string }) => Promise<T>): Promise<T> {
  let agreed: { agreed: string } | undefined;
  for (;;) {
    try {
      return await send(agreed);
    } catch (error) {
      const change = (error as { details?: { access?: AccessChange } } | null)?.details?.access;
      if (!(error instanceof ApiError) || error.code !== 'access_changes' || !change || !ask) throw error;
      const answer = before.then(() => ask?.(change) ?? false);
      before = answer.catch(() => {});
      if (!(await answer)) throw new ApiError('not agreed', 409, NOT_AGREED);
      agreed = { agreed: change.mark };
    }
  }
}
