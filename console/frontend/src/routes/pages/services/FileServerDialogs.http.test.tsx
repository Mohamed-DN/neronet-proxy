// @vitest-environment-options { "url": "http://192.0.2.10:8080/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import type { FileServer } from '../../../services/queries/spaces';
import { renderUI } from '../../../test/harness';
import { TokenDialog } from './FileServerDialogs';

afterEach(() => vi.unstubAllGlobals());

it('gives no command that the file server would refuse when the console is open over http', async () => {
  const token = `nfs_${'a'.repeat(43)}`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ token }), { headers: { 'content-type': 'application/json' } }))
  );
  const server = { id: 'spp-1', name: 'Home' } as FileServer;
  renderUI(
    <QueryClientProvider client={new QueryClient()}>
      <TokenDialog server={server} onClose={() => {}} />
    </QueryClientProvider>
  );
  await userEvent.click(screen.getByRole('button', { name: 'Generate new token' }));
  expect(await screen.findByText(/Open the console at its https address and/)).toBeInTheDocument();
  expect(screen.queryByText(/nerofs-spaces connect/)).toBeNull();
  expect(screen.queryByText(token)).toBeNull();
});
