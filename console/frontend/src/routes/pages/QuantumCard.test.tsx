import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { MeshNode, Organization } from '../../services/types';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { QuantumCard } from './QuantumCard';

const organization = (part: Partial<Organization>) => ({ id: 'org-1', name: 'Home', ...part }) as Organization;
const updated = { id: 'n1', name: 'server', organization_id: 'org-1', hybrid_handshake: true };
const old = { id: 'n2', name: 'old laptop', organization_id: 'org-1', hybrid_handshake: false };
const phone = { id: 'n3', name: 'phone', organization_id: 'org-1', device_kind: 'profile' };

describe('QuantumCard', () => {
  let sent: unknown[] = [];
  let nodes: Partial<MeshNode>[] = [];
  beforeEach(() => {
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') sent.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(init?.method === 'PUT' ? { organization: {} } : { nodes }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());
  const show = (org: Organization) =>
    renderUI(
      <QueryClientProvider client={createQueryClient()}>
        <QuantumCard organization={org} />
      </QueryClientProvider>
    );

  it('names the devices that would stay out and asks before it leaves them out', async () => {
    nodes = [updated, old, phone] as Partial<MeshNode>[];
    const user = userEvent.setup();
    const { container } = show(organization({ require_hybrid: false }));
    expect(await screen.findByText(/do not have it yet: old laptop\./)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole('switch', { name: 'Only connections protected this way' }));
    expect(sent).toEqual([]);
    await user.click(await screen.findByRole('button', { name: 'Leave them out' }));
    await waitFor(() => expect(sent).toEqual([{ require_hybrid: true }]));
  });

  it('is switched on at once when every device has it, and store apps do not count', async () => {
    nodes = [updated, phone] as Partial<MeshNode>[];
    const user = userEvent.setup();
    show(organization({ require_hybrid: false }));
    expect(await screen.findByText(/All your devices with the NeroNet program have it/)).toBeInTheDocument();
    await user.click(screen.getByRole('switch'));
    await waitFor(() => expect(sent).toEqual([{ require_hybrid: true }]));
  });

  it('says who is out while it is on, and is absent for a control plane without the setting', async () => {
    nodes = [updated, old] as Partial<MeshNode>[];
    const { unmount } = show(organization({ require_hybrid: true }));
    expect(await screen.findByText(/cannot reach your other devices until you update them: old laptop/)).toBeVisible();
    unmount();
    show(organization({}));
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });
});
