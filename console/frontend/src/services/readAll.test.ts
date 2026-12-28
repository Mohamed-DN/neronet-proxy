import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiRequest } from './apiClient';
import { readAll } from './readAll';

vi.mock('./apiClient', () => ({ apiRequest: vi.fn() }));

const entries = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ id: `n${from + i}` }));
const signal = new AbortController().signal;

describe('readAll', () => {
  beforeEach(() => vi.mocked(apiRequest).mockReset());

  it('reads until the server says that there is no more, each entry once', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ nodes: entries(0, 100), has_more: true })
      .mockResolvedValueOnce({ nodes: entries(99, 420), has_more: false });
    const all = await readAll('/nodes', 'nodes', signal);
    expect(all).toHaveLength(420);
    expect(vi.mocked(apiRequest).mock.calls.map(([path]) => path)).toEqual(['/nodes', '/nodes?limit=500&offset=100']);
  });

  it('gives nothing rather than half a list when a later part fails', async () => {
    vi.mocked(apiRequest)
      .mockResolvedValueOnce({ nodes: entries(0, 100), has_more: true })
      .mockRejectedValueOnce(new Error('gone'));
    await expect(readAll('/nodes', 'nodes', signal)).rejects.toThrow('gone');
  });

  it('ends on an empty part, whatever the server says', async () => {
    vi.mocked(apiRequest).mockResolvedValue({ nodes: [], has_more: true });
    await expect(readAll('/nodes', 'nodes', signal)).resolves.toEqual([]);
  });
});
