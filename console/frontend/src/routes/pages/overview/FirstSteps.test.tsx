import { QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import { createQueryClient } from '../../../services/queries/client';
import type { MeshNode } from '../../../services/types';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { ShellProvider } from '../../shell';
import { FirstSteps, firstSteps } from './FirstSteps';

const server = { id: 's', name: 'Office NAS', device_kind: 'mesh' } as MeshNode;
const gateway = { id: 'g', name: 'Gateway', device_kind: 'mesh', is_profile_gateway: true } as MeshNode;
const phone = { id: 'p', name: 'Phone', device_kind: 'profile' } as MeshNode;
const generated = { id: 'x', name: 'Go-Node-f8d1790e', device_kind: 'mesh' } as MeshNode;

const undone = (nodes: MeshNode[], rules = false) =>
  firstSteps(nodes, rules)
    .filter((s) => !s.done)
    .map((s) => s.id);

describe('firstSteps', () => {
  it('ticks each step by what the network has', () => {
    expect(undone([])).toEqual(['server', 'gateway', 'phone', 'rules']);
    expect(undone([server])).toEqual(['gateway', 'phone', 'rules']);
    expect(undone([server, gateway, phone])).toEqual(['rules']);
    expect(undone([server, gateway, phone], true)).toEqual([]);
  });

  it('asks for names only while a device has a generated one', () => {
    expect(undone([generated, gateway, phone], true)).toEqual(['names']);
  });
});

describe('FirstSteps', () => {
  let nodes: MeshNode[] = [];
  let defaultPolicy = 'open';

  beforeEach(() => {
    localStorage.clear();
    nodes = [server];
    defaultPolicy = 'open';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const body = String(url).includes('/acl/default-policy')
          ? { default_policy: defaultPolicy }
          : String(url).includes('/acl/rules')
            ? { rules: [], epoch: 1, policy_is_open: true, count: 0 }
            : { nodes };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const show = () =>
    renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <ShellProvider>
          <MemoryRouter>
            <FirstSteps />
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    );

  it('explains the next step only, and can be put away for good', async () => {
    const { container, unmount } = show();
    expect(await screen.findByText('1 of 4 steps done')).toBeInTheDocument();
    expect(screen.getByText(/enter the network through one of your servers/)).toBeInTheDocument();
    expect(screen.queryByText(/every device reaches every other/)).not.toBeInTheDocument();
    await expectNoAxeViolations(container);

    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByTestId('first-steps')).not.toBeInTheDocument();
    unmount();
    show();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(screen.queryByTestId('first-steps')).not.toBeInTheDocument();
  });

  it('is gone once everything is done', async () => {
    nodes = [server, gateway, phone];
    defaultPolicy = 'deny';
    show();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.queryByTestId('first-steps')).not.toBeInTheDocument();
  });
});
