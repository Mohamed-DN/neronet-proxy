/** How long a read waits for the server to begin its answer. */
const READ_MS = 30_000;
/** A change may have work to do before it answers, and giving up early would leave the person not knowing. */
const CHANGE_MS = 90_000;
/** The steps of a sign-in and of its renewal: every other request waits for them. */
export const SESSION_MS = 30_000;

/** The server took the request and said nothing in time. Whether a change was made is not known. */
export class NoAnswerError extends Error {
  /** As in ApiError: nothing came back. */
  readonly status = 0;
  readonly code = 'no_answer';

  constructor() {
    super('The server did not answer in time');
    this.name = 'NoAnswerError';
  }
}

/**
 * fetch that ends when no answer begins in time: a browser waits for minutes on a server that hangs, and the page with
 * it. Once the answer begins the time no longer counts, so a long one may arrive slowly. An abort by the caller stays one.
 */
export async function timedFetch(url: string, init: RequestInit = {}, ms?: number): Promise<Response> {
  const { signal, method = 'GET' } = init;
  const ending = new AbortController();
  const passOn = () => ending.abort();
  if (signal?.aborted) passOn();
  // Not taken off once the answer begins: the caller may still stop the reading of it.
  signal?.addEventListener('abort', passOn, { once: true });
  let late = false;
  const timer = setTimeout(
    () => {
      late = true;
      ending.abort();
    },
    ms ?? (method === 'GET' ? READ_MS : CHANGE_MS)
  );
  try {
    return await fetch(url, { ...init, signal: ending.signal });
  } catch (error) {
    if (late && !signal?.aborted) throw new NoAnswerError();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
