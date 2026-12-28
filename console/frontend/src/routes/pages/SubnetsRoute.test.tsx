import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SubnetsRoute from './SubnetsRoute';
import { ShellProvider } from '../shell';
import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import type { Compartment, CompartmentPeering, TopologyNode } from '../../services/types';
import '../../i18n';

const compartment = (id: string, name: string, slug: string): Compartment => ({
  id,
  organization_id: 'org-default',
  name,
  slug,
  subnet_cidr: '100.64.0.0/24',
  is_hidden: false
});

const node = (id: string, name: string, country: string, compartmentId: string): TopologyNode => ({
  id,
  name,
  role: 'CLIENT_ORIGIN',
  country,
  overlay_ipv4: null,
  is_healthy: true,
  is_quarantined: false,
  latency_ms: null,
  compartment_id: compartmentId,
  compartment_name: '',
  is_ghost_vault: false
});

const COMPARTMENTS = [
  compartment('cmp-org-default', 'Default Compartment', 'default'),
  compartment('cmp-lab', 'Lab', 'lab'),
  compartment('cmp-guests', 'Guests', 'guests')
];
const NODES = [
  node('n1', 'Rome', 'IT', 'cmp-org-default'),
  node('n2', 'Berlin', 'DE', 'cmp-lab'),
  node('n3', 'Paris', 'FR', 'cmp-lab')
];
const PEERINGS: CompartmentPeering[] = [
  {
    id: 'peer-1',
    organization_id: 'org-default',
    src_compartment_id: 'cmp-lab',
    dst_compartment_id: 'cmp-org-default',
    policy: 'allow'
  }
];

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function json(data: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
  );
}

let calls: Call[];

function stubApi() {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(init.body as string) : undefined;
      if (method !== 'GET') calls.push({ method, url, body });

      if (method === 'POST' && url.endsWith('/api/compartments')) {
        return json({ compartment: compartment('cmp-office', body.name, 'office') }, 201);
      }
      if (method === 'POST' && url.includes('/members')) {
        return json({ moved: body.node_ids });
      }
      if (method === 'POST' && url.includes('/peerings/create')) {
        return json({ peering: { id: 'peer-new', ...body } }, 201);
      }
      if (method === 'DELETE') return json({ success: true });
      if (url.includes('/api/compartments/peerings/list')) return json({ peerings: PEERINGS });
      if (url.includes('/api/compartments')) return json({ compartments: COMPARTMENTS });
      if (url.includes('/api/stats/topology')) {
        return json({ nodes: NODES, links: [], total_nodes: NODES.length, policy_is_open: true });
      }
      return json({});
    }) as unknown as typeof fetch
  );
}

/** Who is at the console, and whether their session has the hidden segments open. */
let session = { org_role: 'owner', compartment_access: 'standard' };

function renderSubnets(theme: 'light' | 'dark' = 'light') {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  return renderUI(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider
        value={
          {
            user: { id: 'usr-1', username: 'anna', organization_id: 'org-default', ...session }
          } as unknown as AuthValue
        }
      >
        <ShellProvider>
          <MemoryRouter>
            <SubnetsRoute />
          </MemoryRouter>
        </ShellProvider>
      </AuthContext.Provider>
    </QueryClientProvider>,
    { theme }
  );
}

const card = (name: string) => screen.getByRole('heading', { name }).closest('li') as HTMLElement;

describe('Sub-networks page', () => {
  beforeEach(() => stubApi());
  afterEach(() => vi.restoreAllMocks());

  it('shows each sub-network with its devices and what it is connected to', async () => {
    const { container } = renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });

    const lab = card('Lab');
    expect(within(lab).getByText('Berlin')).toBeInTheDocument();
    expect(within(lab).getByText('Paris')).toBeInTheDocument();
    expect(within(lab).getByText('2 devices')).toBeInTheDocument();
    expect(within(lab).getByText('Main segment')).toBeInTheDocument();

    expect(within(card('Guests')).getByText('Isolated')).toBeInTheDocument();
    // The default sub-network comes first and cannot be deleted.
    const regions = screen.getAllByRole('heading', { level: 2 }).map((h) => h.closest('li') as HTMLElement);
    expect(within(regions[0]!).getByRole('heading', { name: 'Main segment' })).toBeInTheDocument();
    expect(within(regions[0]!).queryByRole('button', { name: 'Delete segment' })).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it('creates a sub-network and moves the chosen devices into it', async () => {
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });

    await user.click(screen.getByRole('button', { name: 'Create segment' }));
    await user.type(screen.getByPlaceholderText('E.g. Lab, Rome office, Guests'), 'Office');
    await user.click(screen.getByLabelText('Rome, IT'));
    await user.click(screen.getByRole('button', { name: 'Create segment' }));

    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toMatchObject({ method: 'POST', body: { name: 'Office' } });
    expect(calls[0]!.url).toMatch(/\/api\/compartments$/);
    expect(calls[1]).toMatchObject({ method: 'POST', body: { node_ids: ['n1'] } });
    expect(calls[1]!.url).toContain('/api/compartments/cmp-office/members');
  });

  it('refuses to create a sub-network without a name', async () => {
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });

    await user.click(screen.getByRole('button', { name: 'Create segment' }));
    await user.click(screen.getByRole('button', { name: 'Create segment' }));

    expect(await screen.findByText('Enter a name for the segment.')).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('connects an isolated sub-network, and disconnects a connected one', async () => {
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Guests' });

    await user.click(within(card('Guests')).getByRole('button', { name: 'Connect' }));
    await user.click(screen.getByRole('button', { name: 'Connect segments' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: { src_compartment_id: 'cmp-guests', dst_compartment_id: 'cmp-org-default', policy: 'allow' }
    });

    await user.click(within(card('Lab')).getByRole('button', { name: 'Disconnect from Main segment' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ method: 'DELETE' });
    expect(calls[1]!.url).toContain('/api/compartments/peerings/peer-1');
  });

  it('moves a device back to the default sub-network', async () => {
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });

    await user.click(within(card('Lab')).getByRole('button', { name: 'Move Berlin to the main segment' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ method: 'POST', body: { node_ids: ['n2'] } });
    expect(calls[0]!.url).toContain('/api/compartments/cmp-org-default/members');
  });

  it('deletes a sub-network only after confirmation', async () => {
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Guests' });

    await user.click(within(card('Guests')).getByRole('button', { name: 'Delete segment' }));
    expect(calls).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Delete segment' }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ method: 'DELETE' });
    expect(calls[0]!.url).toMatch(/\/api\/compartments\/cmp-guests$/);
  });
});

describe('Network segments: plain language and honest failures', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('an empty network offers Add device and says what to do', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/compartments/peerings')) return json({ peerings: [] });
        if (url.includes('/api/compartments')) return json({ compartments: [COMPARTMENTS[0]] });
        if (url.includes('/api/stats/topology')) {
          return json({ nodes: [], links: [], total_nodes: 0, policy_is_open: true });
        }
        return json({});
      })
    );

    const { container } = renderSubnets();

    expect(await screen.findByRole('button', { name: 'Add device' })).toBeInTheDocument();
    expect(
      screen.getByText('No devices registered yet. Register the first device to create a segment.')
    ).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('offers no link when there is no other sub-network', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/compartments/peerings')) return json({ peerings: [] });
        if (url.includes('/api/compartments')) return json({ compartments: [COMPARTMENTS[0]] });
        if (url.includes('/api/stats/topology')) {
          return json({ nodes: [{ id: 'n1', name: 'Berlin' }], links: [], total_nodes: 1, policy_is_open: true });
        }
        return json({});
      })
    );

    renderSubnets();

    expect(await screen.findByRole('button', { name: 'Add devices' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect' })).not.toBeInTheDocument();
  });

  it('the delete dialog does not say the change cannot be undone', async () => {
    const user = userEvent.setup();
    stubApi();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Guests' });

    await user.click(within(card('Guests')).getByRole('button', { name: 'Delete segment' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete Guests?' });

    expect(
      within(dialog).getByText('Its devices return to the main segment and its connections are removed.')
    ).toBeInTheDocument();
    expect(dialog.textContent).not.toMatch(/cannot be undone|non si può annullare/i);
  });

  it('a failed change shows the main message, why, and none of the words of the server', async () => {
    const user = userEvent.setup();
    stubApi();
    const base = vi.mocked(fetch).getMockImplementation();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') return json({ error: 'Compartment has members' }, 500);
        return base!(url, init);
      })
    );
    renderSubnets();
    await screen.findByRole('heading', { name: 'Guests' });

    await user.click(within(card('Guests')).getByRole('button', { name: 'Delete segment' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Delete Guests?' })).getByRole('button', {
        name: 'Delete segment'
      })
    );

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Nothing was changed')).toBeInTheDocument();
    expect(within(alert).getByText(/^Server error/)).toBeInTheDocument();
    expect(within(alert).queryByText(/Compartment has members/)).not.toBeInTheDocument();
  });

  it.each(['light', 'dark'] as const)('has no axe violations with sub-networks in the %s theme', async (theme) => {
    stubApi();
    const { container, unmount } = renderSubnets(theme);
    await screen.findByRole('heading', { name: 'Guests' });
    await expectNoAxeViolations(container, theme);
    unmount();
  });
});

describe('Hidden segments', () => {
  const HIDDEN = { ...compartment('cmp-vault', 'Vault', 'vault-x'), is_hidden: true };
  const CONTROLS = /Make hidden|Make visible|^Share$|Stop sharing|Hide hidden segments/;

  function stubOpen() {
    stubApi();
    const plain = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/api/compartments')) {
          return json({ compartments: [...COMPARTMENTS, HIDDEN] });
        }
        if (url.endsWith('/members') && method === 'GET') {
          return json({
            members: [
              { user_id: 'usr-1', username: 'anna' },
              { user_id: 'usr-2', username: 'berto' }
            ]
          });
        }
        if (method !== 'GET' && url.includes('/openers')) {
          calls.push({ method, url, body: init?.body ? JSON.parse(init.body as string) : undefined });
          return json({ success: true });
        }
        if (method === 'PUT') {
          calls.push({ method, url, body: JSON.parse(init!.body as string) });
          return json({ compartment: HIDDEN });
        }
        return plain(url, init);
      })
    );
  }

  beforeEach(() => {
    session = { org_role: 'owner', compartment_access: 'root' };
  });
  afterEach(() => {
    session = { org_role: 'owner', compartment_access: 'standard' };
    vi.restoreAllMocks();
  });

  it('has the button to show them and no other control of theirs while they are not open', async () => {
    session = { org_role: 'owner', compartment_access: 'standard' };
    stubApi();
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });

    expect(screen.getByRole('button', { name: 'Show hidden segments' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: CONTROLS })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Create segment' }));
    expect(screen.queryByLabelText('Hidden')).toBeNull();
  });

  it('judges by the session and not by the list: open with nothing hidden still offers to hide', async () => {
    stubApi();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });
    expect(screen.getByRole('button', { name: 'Hide hidden segments' })).toBeInTheDocument();
    expect(within(card('Lab')).getByRole('button', { name: 'Make hidden' })).toBeInTheDocument();
    expect(within(card('Main segment')).queryByRole('button', { name: CONTROLS })).toBeNull();
  });

  it('creates a hidden one only when ticked', async () => {
    stubApi();
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Lab' });
    await user.click(screen.getByRole('button', { name: 'Create segment' }));
    await user.type(screen.getByPlaceholderText('E.g. Lab, Rome office, Guests'), 'Office');
    await user.click(screen.getByLabelText('Hidden'));
    await user.click(screen.getByRole('button', { name: 'Create segment' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.body).toEqual({ name: 'Office', is_hidden: true });
  });

  it('hides and shows a segment after a confirmation', async () => {
    stubOpen();
    const user = userEvent.setup();
    const { container } = renderSubnets();
    await screen.findByRole('heading', { name: 'Vault' });
    await expectNoAxeViolations(container);

    await user.click(within(card('Vault')).getByRole('button', { name: 'Make visible' }));
    let dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Every administrator will see the segment and its devices.');
    expect(dialog).toHaveTextContent('Past log entries stay hidden.');
    expect(calls).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Make visible' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ method: 'PUT', body: { is_hidden: false } });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await user.click(within(card('Lab')).getByRole('button', { name: 'Make hidden' }));
    dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Make hidden' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ body: { is_hidden: true } });
    expect(calls[1]!.url).toContain('/api/compartments/cmp-lab');
  });

  it('shares with a person, with the same answer for anybody, and takes it back', async () => {
    stubOpen();
    const user = userEvent.setup();
    renderSubnets();
    await screen.findByRole('heading', { name: 'Vault' });

    await user.click(within(card('Vault')).getByRole('button', { name: 'Share' }));
    const dialog = screen.getByRole('dialog');
    await user.click(within(dialog).getByRole('combobox', { name: /User/ }));
    expect(screen.queryByRole('option', { name: 'anna' })).toBeNull();
    await user.click(await screen.findByRole('option', { name: 'berto' }));
    await user.click(within(dialog).getByRole('button', { name: 'Share' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent(
      'If the user has an unlock password, they now see the segment.'
    );
    expect(calls[0]).toMatchObject({ method: 'POST', body: { user_id: 'usr-2' } });
    expect(calls[0]!.url).toContain('/api/compartments/cmp-vault/openers');
    await user.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);

    await user.click(within(card('Vault')).getByRole('button', { name: 'Stop sharing' }));
    const confirm = screen.getByRole('dialog');
    expect(confirm).toHaveTextContent('The segment stays visible only with your unlock password.');
    await user.click(within(confirm).getByRole('button', { name: 'Stop sharing' }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ method: 'DELETE' });
  });

  it('leaves sharing to owners and administrators, and changing to whoever may change segments', async () => {
    stubOpen();
    session = { org_role: 'network_admin', compartment_access: 'root' };
    const network = renderSubnets();
    await screen.findByRole('heading', { name: 'Vault' });
    expect(within(card('Vault')).getByRole('button', { name: 'Make visible' })).toBeInTheDocument();
    expect(within(card('Vault')).queryByRole('button', { name: /^Share$|Stop sharing/ })).toBeNull();
    network.unmount();

    session = { org_role: 'auditor', compartment_access: 'root' };
    renderSubnets();
    await screen.findByRole('heading', { name: 'Vault' });
    expect(within(card('Vault')).queryByRole('button', { name: CONTROLS })).toBeNull();
  });

  it('says that nothing came while the server is away, and never that there are no devices', async () => {
    const base = vi.mocked(fetch).getMockImplementation();
    let away = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) =>
        away && url.includes('/api/stats/topology') ? json({ error: 'x' }, 500) : base!(url, init)
      )
    );
    renderSubnets();
    expect(screen.queryByText(/No devices enrolled|first device/i)).toBeNull();
    const again = await screen.findByRole('button', { name: 'Try again' }, { timeout: 8000 });
    expect(screen.queryByText(/first device/i)).toBeNull();
    away = false;
    await userEvent.click(again);
    expect(await screen.findByRole('list', { name: 'Network segments' })).toBeInTheDocument();
  }, 12_000);
});
