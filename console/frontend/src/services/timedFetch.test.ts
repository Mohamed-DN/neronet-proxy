import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, apiRequest } from './apiClient';
import { clearSession, storeSession } from './authToken';
import { answerLost, causeOf } from './because';
import { getConnectionState, resetConnectionState } from './connection';
import { createQueryClient } from './queries/client';
import { NoAnswerError, timedFetch } from './timedFetch';

/** A server that takes the request and never answers. */
const hangs = () =>
  vi.fn(
    (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const stop = () => reject(new DOMException('aborted', 'AbortError'));
        if (init.signal?.aborted) stop();
        init.signal?.addEventListener('abort', stop);
      })
  );

describe('a server that never answers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetConnectionState();
    storeSession({ token: 'access-1' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearSession();
  });

  it('ends a read after half a minute, as a server that cannot be reached', async () => {
    vi.stubGlobal('fetch', hangs());
    const outcome = apiRequest('/nodes').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(getConnectionState().status).not.toBe('offline');
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: 'no_answer' });
    expect(getConnectionState().status).toBe('offline');
  });

  it('gives a change longer, and then says that it may have been made', async () => {
    vi.stubGlobal('fetch', hangs());
    let error: unknown;
    void apiRequest('/groups', { method: 'POST', body: {} }).catch((e: unknown) => (error = e));
    await vi.advanceTimersByTimeAsync(89_000);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(answerLost(error)).toBe(true);
  });

  it('keeps an abort by the page an abort, before and after the request began', async () => {
    vi.stubGlobal('fetch', hangs());
    const page = new AbortController();
    const outcome = apiRequest('/nodes', { signal: page.signal }).catch((e: unknown) => e);
    page.abort();
    expect(await outcome).toMatchObject({ name: 'AbortError' });
    expect(await timedFetch('/x', { signal: page.signal }).catch((e: unknown) => e)).toMatchObject({
      name: 'AbortError'
    });
    expect(getConnectionState().status).not.toBe('offline');
  });

  it('does not count the time once the answer has begun', async () => {
    let given: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        given = init.signal;
        return new Response('{}');
      })
    );
    await timedFetch('/x');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(given?.aborted).toBe(false);
  });

  it('is told to the person as no answer, and not waited for twice more', () => {
    expect(causeOf(new NoAnswerError())).toBe('unreachable');
    const retry = createQueryClient().getDefaultOptions().queries?.retry as (n: number, e: unknown) => boolean;
    expect(retry(0, new ApiError('x', 0, 'no_answer'))).toBe(false);
    expect(retry(0, new ApiError('x', 0))).toBe(true);
  });
});
