import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { Organization } from '../../services/types';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { DeviceAdmissionCard } from './DeviceAdmissionCard';

const organization = (part: Partial<Organization>) => ({ id: 'org-1', name: 'Home', ...part }) as Organization;
const show = (org: Organization) =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <DeviceAdmissionCard organization={org} />
    </QueryClientProvider>
  );

describe('DeviceAdmissionCard', () => {
  let sent: unknown[] = [];
  beforeEach(() => {
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('says what each choice does and saves both settings', async () => {
    const user = userEvent.setup();
    const { container } = show(organization({ require_device_approval: true, device_key_lifetime_days: 180 }));
    expect(screen.getByText(/reaches nothing until an administrator approves it/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole('switch', { name: /^Approval/ }));
    expect(screen.getByText(/enters at once/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Save: New devices' }));
    await waitFor(() => expect(sent).toEqual([{ require_device_approval: false, device_key_lifetime_days: 180 }]));
  });

  it('saves how often keys change only when that was changed', async () => {
    const user = userEvent.setup();
    show(
      organization({ require_device_approval: true, device_key_lifetime_days: 180, device_key_rotation_days: null })
    );
    expect(screen.getByRole('button', { name: 'Save: New devices' })).toBeDisabled();
    await user.click(screen.getByRole('switch'));
    expect(screen.getByText('To save: Approval')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save: New devices' }));
    await waitFor(() => expect(sent).toEqual([{ require_device_approval: false, device_key_lifetime_days: 180 }]));
    await user.click(screen.getByRole('combobox', { name: 'New key every' }));
    await user.click(await screen.findByRole('option', { name: '90 days' }));
    await user.click(screen.getByRole('button', { name: 'Save: New devices' }));
    await waitFor(() => expect(sent[1]).toMatchObject({ device_key_rotation_days: 90 }));
  });

  it('is absent for a control plane without these settings', () => {
    show(organization({}));
    expect(screen.queryByText('New devices')).not.toBeInTheDocument();
  });
});
