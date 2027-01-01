import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { Organization } from '../../services/types';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { OwnDevicesCard } from './OwnDevicesCard';

const DEVICES = [
  { id: 'n1', name: 'Laptop', person: 'anna', source: 'assigned', forwards: false, confirmed: false },
  { id: 'n2', name: 'Phone', person: 'anna', source: 'declared', forwards: false, confirmed: false },
  { id: 'n3', name: 'Shared PC', person: 'anna', source: 'signed-in', forwards: false, confirmed: false }
];
const IMPACT = {
  computed: true,
  devices: 3,
  changes: [],
  truncated: false,
  every_organization: false,
  summary: { losing: 0, gaining: 2, unchanged: 0, pairs: 6 }
};

function render(view: unknown, policy: 'open' | 'deny' = 'deny') {
  const sent: { method: string; url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') sent.push({ method, url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(url.endsWith('/impact') ? IMPACT : view), {
        headers: { 'content-type': 'application/json' }
      });
    })
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const organization = { id: 'o', name: 'O', slug: 'o', default_policy: policy } as Organization;
  const rendered = renderUI(
    <QueryClientProvider client={client}>
      <OwnDevicesCard organization={organization} />
    </QueryClientProvider>
  );
  return { ...rendered, sent, client };
}

describe('the switch for the devices of one person', () => {
  beforeEach(async () => void (await i18n.changeLanguage('en')));
  afterEach(() => vi.unstubAllGlobals());

  it('ticks nobody who is only signed in, shows what changes, and closes the rest in one step', async () => {
    const user = userEvent.setup();
    const { sent, container } = render({ mode: 'off', devices: DEVICES }, 'open');
    const save = await screen.findByRole('button', { name: /^Save/ });
    expect(save).toBeDisabled();
    await user.click(screen.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /Allowed, confirmed by the user/ }));
    expect(screen.getByRole('checkbox', { name: 'Laptop, owned by anna' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Phone, owned by anna' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Shared PC, owned by anna' })).not.toBeChecked();
    expect(screen.getByText(/can communicate now, even those of different users/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Set the default rule to Block' }));
    await waitFor(() => expect(save).toBeEnabled());
    await expectNoAxeViolations(container);
    const change = { mode: 'person', devices: ['n1', 'n2'], default_policy: 'deny' };
    expect(sent.at(-1)).toEqual({ method: 'POST', url: '/api/acl/own-devices/impact', body: change });
    await user.click(save);
    await waitFor(() => expect(sent.at(-1)).toEqual({ method: 'PUT', url: '/api/acl/own-devices', body: change }));
  });

  it('shows who takes part, and has nothing to save until something changes', async () => {
    const { sent } = render({ mode: 'admin', devices: DEVICES.map((d) => ({ ...d, confirmed: d.id === 'n1' })) });
    expect(await screen.findByRole('checkbox', { name: 'Laptop, owned by anna' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Phone, owned by anna' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: /^Save/ })).toBeDisabled();
    expect(screen.queryByText(/can communicate now, even those of different users/)).toBeNull();
    expect(sent).toEqual([]);
  });
});

describe('a later read that fails', () => {
  it('keeps what was chosen and not yet saved', async () => {
    const user = userEvent.setup();
    const { client } = render({ mode: 'off', devices: DEVICES });
    await user.click(await screen.findByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /Allowed, confirmed by the user/ }));
    await user.click(screen.getByRole('checkbox', { name: 'Shared PC, owned by anna' }));

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 }))
    );
    await act(() => client.refetchQueries());

    expect(await screen.findByText(/Couldn't load|Could not load/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Shared PC, owned by anna' })).toBeChecked();
  });
});
