import { onlineManager } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { ApiError } from '../apiClient';
import { because, changeFailed } from '../because';
import { createQueryClient } from './client';

describe('a change sent while offline', () => {
  afterEach(() => onlineManager.setOnline(true));

  it('fails at once, and does not run by itself when the network is back', async () => {
    onlineManager.setOnline(false);
    const send = vi.fn(async () => {
      throw new ApiError('Failed to fetch', 0);
    });
    const client = createQueryClient();
    const change = client.getMutationCache().build(client, { mutationFn: send });
    const outcome = change.execute(undefined).catch((error: unknown) => error);

    await vi.waitFor(() => expect(change.state.status).toBe('error'), { timeout: 200 });
    expect(change.state.isPaused).toBe(false);
    await expect(outcome).resolves.toBeInstanceOf(ApiError);

    onlineManager.setOnline(true);
    await client.resumePausedMutations();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('a change whose answer is lost', () => {
  const run = async (error: ApiError) => {
    const client = createQueryClient();
    const reread = vi.spyOn(client, 'invalidateQueries');
    const change = client.getMutationCache().build(client, {
      mutationFn: async () => {
        throw error;
      }
    });
    await change.execute(undefined).catch(() => {});
    return reread;
  };

  it('has the lists read again, and is not called "not made"', async () => {
    for (const error of [new ApiError('gone quiet', 0), new ApiError('HTTP error 504', 504)]) {
      expect(await run(error)).toHaveBeenCalled();
      expect(changeFailed('It was not created.', error)).toBe(
        "The server didn't respond. Before you try again, check whether it worked."
      );
    }
  });

  it('is left as it was when the server said no', async () => {
    for (const error of [new ApiError('taken', 409), new ApiError('no', 502, 'telegram_no_answer')]) {
      expect(await run(error)).not.toHaveBeenCalled();
      expect(changeFailed('It was not created.', error)).toBe(because('It was not created.', error));
    }
  });
});

describe('a later read that fails', () => {
  const after = async (error: ApiError) => {
    const client = createQueryClient();
    client.setQueryData(['device'], { name: 'nas' });
    await client
      .fetchQuery({
        queryKey: ['device'],
        queryFn: async () => {
          throw error;
        },
        retry: false,
        staleTime: 0
      })
      .catch(() => {});
    return client.getQueryState(['device']);
  };

  it('takes away what is no longer there or no longer allowed', async () => {
    for (const status of [403, 404]) {
      expect(await after(new ApiError('no', status))).toMatchObject({ status: 'error', data: undefined });
    }
  });

  it('leaves what was read when the server is silent or broken', async () => {
    for (const status of [0, 500, 502]) {
      expect(await after(new ApiError('gone quiet', status))).toMatchObject({ status: 'error', data: { name: 'nas' } });
    }
  });
});
