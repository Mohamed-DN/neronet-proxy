import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { DeviceWithoutHybrid, Organization } from '../../services/types';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { QuantumCard } from './QuantumCard';

const organization = (part: Partial<Organization>) => ({ id: 'org-1', name: 'Home', ...part }) as Organization;
const old = { name: 'old laptop', phones: false };
const gateway = { name: 'gateway', phones: true };

describe('QuantumCard', () => {
  let sent: unknown[] = [];
  let without: DeviceWithoutHybrid[] = [];
  let arrives: DeviceWithoutHybrid | null = null;
  beforeEach(() => {
    sent = [];
    arrives = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const put = init?.method === 'PUT';
        const body = put ? JSON.parse(String(init.body)) : null;
        if (put) sent.push(body);
        const late = put && arrives && !body.leave_out;
        if (late && arrives) without = [arrives];
        const said = late
          ? { error: 'left out', code: 'devices_left_out' }
          : put
            ? { organization: {} }
            : { devices: 3, without };
        return new Response(JSON.stringify(said), {
          status: late ? 409 : 200,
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
    without = [old];
    const user = userEvent.setup();
    const { container } = show(organization({ require_hybrid: false }));
    expect(await screen.findByText(/do not have it yet: old laptop\./)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole('switch', { name: 'Only connections protected this way' }));
    expect(sent).toEqual([]);
    await user.click(await screen.findByRole('button', { name: 'Leave them out' }));
    await waitFor(() => expect(sent).toEqual([{ require_hybrid: true, leave_out: true }]));
  });

  it('asks when the server knows of a device that came meanwhile, and says what a gateway takes with it', async () => {
    without = [];
    arrives = gateway;
    const user = userEvent.setup();
    show(organization({ require_hybrid: false }));
    await user.click(await screen.findByRole('switch'));
    expect(await screen.findByText(/Phones that go through gateway/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Leave them out' }));
    await waitFor(() => expect(sent[1]).toEqual({ require_hybrid: true, leave_out: true }));
  });

  it('is switched on at once when every device has it', async () => {
    without = [];
    const user = userEvent.setup();
    show(organization({ require_hybrid: false }));
    expect(await screen.findByText(/All your devices with the NeroNet program have it/)).toBeInTheDocument();
    await user.click(screen.getByRole('switch'));
    await waitFor(() => expect(sent).toEqual([{ require_hybrid: true }]));
  });

  it('says who is out while it is on, and is absent for a control plane without the setting', async () => {
    without = [old];
    const { unmount } = show(organization({ require_hybrid: true }));
    expect(await screen.findByText(/cannot reach your other devices until you update them: old laptop/)).toBeVisible();
    unmount();
    show(organization({}));
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });
});
