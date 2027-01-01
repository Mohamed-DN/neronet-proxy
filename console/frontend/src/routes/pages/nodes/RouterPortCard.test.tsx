import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';

import '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import type { MeshNode } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { RouterPortCard } from './RouterPortCard';

const device = (router_port: MeshNode['router_port']) => ({ id: 'home', name: 'home', router_port }) as MeshNode;

describe('The port at the router', () => {
  const sent: unknown[] = [];
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        sent.push([`${init?.method} ${url}`, JSON.parse(String(init?.body))]);
        return new Response('{"node":{}}', { headers: { 'Content-Type': 'application/json' } });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (port: MeshNode['router_port'], mayChange = true) =>
    renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <RouterPortCard device={device(port)} mayChange={mayChange} />
      </QueryClientProvider>
    );

  it('is off until somebody switches it on', async () => {
    const { container } = show({ on: false, state: null });
    expect(screen.getByRole('switch')).not.toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('Off');
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(sent).toEqual([['PUT /api/nodes/home/router-port', { on: true }]]));
  });

  it.each([
    [{ on: true, state: 'open', port: 51820, with: 'UPnP' } as const, 'Open: UDP port 51820 (UPnP).'],
    [
      { on: true, state: 'refused', with: 'UPnP', code: 725 } as const,
      'The router refused the request (UPnP, code 725).'
    ],
    [{ on: true, state: 'none' } as const, 'No answer from the router.'],
    [{ on: true, state: 'inside' } as const, 'second router'],
    [{ on: true, state: 'asking' } as const, 'Asking the router'],
    [{ on: true, state: null } as const, "hasn't reported"]
  ])('says what the router answered', (port, words) => {
    show(port);
    expect(screen.getByRole('status')).toHaveTextContent(words);
  });

  it('has no switch for whoever may not change it, and is not there for a device that cannot ask', () => {
    const { unmount } = show({ on: false, state: null }, false);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    unmount();
    show(null);
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });
});
