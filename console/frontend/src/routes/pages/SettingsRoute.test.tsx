import { QueryClientProvider } from '@tanstack/react-query';
import commands from '../../i18n/locales/en/command.json';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { ShellProvider } from '../shell';
import SettingsRoute from './SettingsRoute';
import { setLanguage } from '../../i18n';

// The page used to keep every setting in local state and pretend to apply it. It now
// reads the organization from the control plane and saves with PUT.

function authFor(role: string, withOrg = true) {
  const user = { id: 'u1', username: 'owner', role, ...(withOrg ? { organization_id: 'org-a' } : {}) };
  const auth: AuthValue = {
    user,
    role,
    token: null,
    loading: false,
    isAuthenticated: true,
    switchRole: () => {},
    login: async () => user,
    loginFromShared: async () => user,
    completeMfaSignIn: async () => user,
    logout: async () => {},
    refreshUser: async () => {}
  };
  return auth;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const gatewayNode = {
  id: 'node-gw',
  name: 'HQ Gateway',
  overlay_ipv4: '100.64.10.1',
  device_kind: 'mesh',
  is_profile_gateway: true,
  profile_gateway_endpoint: 'gw.example.org:51820'
};
const branchNode = {
  id: 'node-gw2',
  name: 'Branch',
  overlay_ipv4: '100.64.10.2',
  device_kind: 'mesh',
  is_profile_gateway: true,
  profile_gateway_endpoint: 'branch.example.org:51820'
};
const spareNode = { id: 'node-spare', name: 'Spare server', overlay_ipv4: '100.64.10.3', device_kind: 'mesh' };
const phoneNode = { id: 'node-phone', name: 'Ada phone', overlay_ipv4: '100.64.10.9', device_kind: 'profile' };

const GATEWAYS = [
  {
    node_id: 'node-gw',
    name: 'HQ Gateway',
    endpoint: 'gw.example.org:51820',
    public_key: 'k1',
    is_default: true,
    devices: 1,
    online: true,
    overlay_ipv4: '100.64.10.1',
    last_seen_at: new Date(Date.now() - 30_000).toISOString()
  },
  {
    node_id: 'node-gw2',
    name: 'Branch',
    endpoint: 'branch.example.org:51820',
    public_key: 'k2',
    is_default: false,
    devices: 2,
    online: false,
    overlay_ipv4: '100.64.10.2',
    last_seen_at: null
  }
];

const IMPACT = {
  computed: true,
  devices: 2,
  truncated: false,
  summary: { pairs: 1, losing: 0, gaining: 1, unchanged: 0 },
  changes: [
    {
      source: { id: 'node-gw', name: 'HQ Gateway' },
      destination: { id: 'node-gw2', name: 'Branch' },
      lost: [],
      gained: [{ protocol: 'ALL', port_start: 0, port_end: 65535 }],
      still_open: [],
      before: 'none',
      after: 'all'
    }
  ],
  every_organization: false
};
const REFUSED = {
  test_id: 'pt-1',
  organization_id: 'org-a',
  source_ip: '100.64.10.1',
  destination_ip: '100.64.10.2',
  protocol: 'TCP',
  port: 9100,
  expect: 'DROP',
  got: 'ACCEPT',
  description: 'The printer stays closed'
};

interface RenderOptions {
  putStatus?: number;
  role?: string;
  nodes?: unknown[];
  gateways?: unknown[];
  deleteAnswer?: { status: number; body: unknown };
  withOrg?: boolean;
  modulesFail?: boolean;
  policyRefused?: boolean;
  path?: string;
  access?: { wireguard_wss: boolean; amneziawg: boolean; amneziawg_ready: boolean };
}

function render({
  putStatus = 200,
  role = 'user',
  nodes = [gatewayNode, branchNode, spareNode, phoneNode],
  gateways = GATEWAYS,
  deleteAnswer = { status: 200, body: { removed: 'node-gw2' } },
  withOrg = true,
  modulesFail = false,
  policyRefused = false,
  path = '/settings',
  access = { wireguard_wss: true, amneziawg: false, amneziawg_ready: false }
}: RenderOptions = {}) {
  let accessNow = access;
  let policyNow = 'deny';
  const accessPuts: unknown[] = [];
  const puts: unknown[] = [];
  const gatewayPuts: unknown[] = [];
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') calls.push(`${method} ${url}`);
      if (url === '/api/acl/impact') return json(IMPACT);
      if (url === '/api/acl/default-policy' && method === 'PUT') {
        if (policyRefused) return json({ error: 'policy_tests_failed', failures: [REFUSED] }, 409);
        policyNow = JSON.parse(String(init?.body)).default_policy;
        return json({ organization_id: 'org-a', default_policy: policyNow, epoch: 2 });
      }
      if (url === '/api/organizations/org-a' && method === 'PUT') {
        const body = JSON.parse(String(init?.body));
        puts.push(body);
        return putStatus === 200
          ? json({ organization: { id: 'org-a', name: 'A', slug: 'a', ...body, profile: 'standard' } })
          : json({ error: 'Forbidden' }, putStatus);
      }
      if (url === '/api/devices/gateway' && method === 'PUT') {
        gatewayPuts.push(JSON.parse(String(init?.body)));
        return json({
          gateway: { node_id: 'node-spare', public_key: 'k3', endpoint: 'spare.example.org:51820', is_default: false }
        });
      }
      if (url.startsWith('/api/devices/gateways/') && method === 'PUT') {
        return json({ gateway: { ...GATEWAYS[1], is_default: true } });
      }
      if (url.startsWith('/api/devices/gateways/') && method === 'DELETE') {
        return json(deleteAnswer.body, deleteAnswer.status);
      }
      if (url === '/api/organizations/org-a/access-methods' && method === 'PUT') {
        const body = JSON.parse(String(init?.body));
        accessPuts.push(body);
        accessNow = { ...body, amneziawg_ready: body.amneziawg || accessNow.amneziawg_ready };
        return json({ organization_id: 'org-a', ...accessNow });
      }
      if (url === '/api/organizations/org-a/access-methods/regenerate' && method === 'POST') {
        return json({ organization_id: 'org-a', ...accessNow, devices_to_redo: 2 });
      }
      if (url === '/api/organizations/org-a/access-methods') return json({ organization_id: 'org-a', ...accessNow });
      if (url === '/api/devices/gateways') return json({ gateways });
      if (url === '/api/acl/own-devices') return json({ mode: 'off', devices: [] });
      if (url === '/api/name-filter') return json({ lists: [], exceptions: [], devices: [] });
      if (url === '/api/organizations/org-a') {
        return json({
          organization: {
            id: 'org-a',
            name: 'A',
            slug: 'a',
            default_policy: policyNow,
            max_netmap_staleness_seconds: 300,
            profile: 'regulated'
          }
        });
      }
      if (url === '/api/organizations/org-a/modules' && modulesFail) return json({ error: 'boom' }, 500);
      if (url === '/api/organizations/org-a/modules') return json({ modules: [{ module_id: 'nuke', enabled: false }] });
      if (url === '/api/nodes') return json({ nodes });
      return json({});
    }) as unknown as typeof fetch
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  const result = renderUI(
    <AuthContext.Provider value={authFor(role, withOrg)}>
      <QueryClientProvider client={client}>
        <ShellProvider>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/settings" element={<SettingsRoute />} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
  return { ...result, puts, gatewayPuts, calls, accessPuts };
}

/** The row of the gateways table that names `name`. */
async function gatewayRow(name: string, table = 'Gateways'): Promise<HTMLElement> {
  const found = await screen.findByRole('table', { name: table });
  // The name cell, not the button labels that also carry the name for a screen reader.
  return (await within(found).findByText(name, { selector: 'td > span' })).closest('tr') as HTMLElement;
}

describe('SettingsRoute', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows what the control plane holds, and passes axe', async () => {
    const { container } = render();
    expect(await screen.findByDisplayValue('300')).toBeInTheDocument();
    expect(screen.getByText('Strict')).toBeInTheDocument();
    expect(screen.getByText('Data erasure')).toBeInTheDocument();
    expect(screen.queryByText(/VLESS Reality|ShadowTLS|QUIC MASQUE/)).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('saves the number alone, so that an old page cannot put the policy back', async () => {
    const u = userEvent.setup();
    const { puts } = render();
    const input = await screen.findByDisplayValue('300');
    await u.clear(input);
    await u.type(input, '600');
    await u.click(screen.getByRole('button', { name: 'Save: Life of the list (seconds)' }));
    await waitFor(() => expect(puts).toEqual([{ max_netmap_staleness_seconds: 600 }]));
  });

  it('shows who gains or loses what before the policy changes, and keeps the number being typed', async () => {
    const u = userEvent.setup();
    const { puts, calls } = render({ role: 'admin' });
    const input = await screen.findByDisplayValue('300');
    await u.clear(input);
    await u.type(input, '600');
    const policy = () => screen.getByRole('combobox', { name: 'Traffic with no rule' });
    await u.click(policy());
    await u.click(await screen.findByRole('option', { name: 'Allowed' }));
    const dialog = await screen.findByRole('dialog', { name: 'Allow traffic with no rule?' });
    expect(await within(dialog).findByText(/1 connection between devices would open/i)).toBeInTheDocument();
    expect(calls).toEqual(['POST /api/acl/impact']);
    // Changing one's mind leaves all as it was.
    await u.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(policy()).toHaveTextContent('Blocked');

    await u.click(policy());
    await u.click(await screen.findByRole('option', { name: 'Allowed' }));
    const yes = () => screen.getByRole('button', { name: 'Allow traffic with no rule' });
    await waitFor(() => expect(yes()).toBeEnabled());
    await u.click(yes());
    await waitFor(() => expect(policy()).toHaveTextContent('Allowed'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).toContain('PUT /api/acl/default-policy');
    expect(puts).toEqual([]);
    expect(input).toHaveValue(600);
  });

  it('keeps the question open and names the policy test that refuses it', async () => {
    const u = userEvent.setup();
    render({ role: 'admin', policyRefused: true });
    await u.click(await screen.findByRole('combobox', { name: 'Traffic with no rule' }));
    await u.click(await screen.findByRole('option', { name: 'Allowed' }));
    const yes = () => screen.getByRole('button', { name: 'Allow traffic with no rule' });
    await waitFor(() => expect(yes()).toBeEnabled());
    await u.click(yes());
    expect(await within(screen.getByRole('dialog')).findByTestId('policy-test-failures')).toHaveTextContent(
      'The printer stays closed'
    );
    expect(screen.getByRole('combobox', { name: 'Traffic with no rule', hidden: true })).toHaveTextContent('Blocked');
  });

  it('shows the policy without letting it change to whoever may not decide', async () => {
    render({ role: 'user' });
    expect(await screen.findByRole('combobox', { name: 'Traffic with no rule' })).toBeDisabled();
  });

  it('refuses to save, and calls nothing, when the session has no organization', async () => {
    const { calls } = render({ withOrg: false });
    expect(await screen.findByText(/not linked to an organization/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save: Life of the list (seconds)' })).toBeNull();
    const urls = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([u]) => u);
    expect(urls.some((u) => u.includes('org-default'))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('shows an error with retry when the feature list cannot be loaded', async () => {
    render({ modulesFail: true });
    await screen.findByDisplayValue('300');
    expect(await screen.findByText('Could not load the features')).toBeInTheDocument();
  });

  it('has two groups, and keeps what is typed in the one that is not in sight', async () => {
    const u = userEvent.setup();
    render();
    const life = await screen.findByDisplayValue('300');
    expect(life.closest('[role=tabpanel]')).toHaveAttribute('data-state', 'inactive');
    await u.click(screen.getByRole('tab', { name: 'Advanced' }));
    expect(life.closest('[role=tabpanel]')).toHaveAttribute('data-state', 'active');
    expect(screen.getByRole('button', { name: 'Save: Life of the list (seconds)' })).toBeDisabled();
    await u.type(life, '0');
    expect(screen.getByText('To save: Life of the list (seconds)')).toBeInTheDocument();
    await u.click(screen.getByRole('tab', { name: 'Everyday' }));
    await u.click(screen.getByRole('tab', { name: 'Advanced' }));
    expect(screen.getByDisplayValue('3000')).toBeInTheDocument();
  });

  it('opens the card in the address, with the titles that the search knows', async () => {
    render({ role: 'super-admin', path: '/settings#modules' });
    const title = await screen.findByRole('heading', { level: 2, name: 'Features' });
    await waitFor(() => expect(title).toHaveFocus());
    for (const group of ['Everyday', 'Advanced']) {
      await userEvent.click(screen.getByRole('tab', { name: group }));
      for (const heading of screen.getAllByRole('heading', { level: 2 })) {
        const card = heading.closest('[data-card]');
        if (!card || card.closest('[data-state=inactive]')) continue;
        expect(heading.textContent).toContain(commands.cards[card.id as keyof typeof commands.cards].title);
      }
    }
  });

  it('says so when the caller may not change the settings', async () => {
    const u = userEvent.setup();
    render({ putStatus: 403 });
    await u.type(await screen.findByDisplayValue('300'), '0');
    await u.click(screen.getByRole('button', { name: 'Save: Life of the list (seconds)' }));
    expect(
      await screen.findByText("Only the organization's owner or an administrator can change these settings.")
    ).toBeInTheDocument();
  });

  it('lists every gateway with its address, the default, the devices it serves and when it was last seen', async () => {
    const { container } = render({ role: 'admin' });
    const hq = await gatewayRow('HQ Gateway');
    expect(within(hq).getByText('gw.example.org:51820')).toBeInTheDocument();
    expect(within(hq).getByText('Default')).toBeInTheDocument();
    expect(within(hq).getByText('1')).toBeInTheDocument();
    const branch = await gatewayRow('Branch');
    expect(within(branch).getByText('branch.example.org:51820')).toBeInTheDocument();
    expect(within(branch).getByText('2')).toBeInTheDocument();
    expect(within(branch).getByText('Never')).toBeInTheDocument();
    expect(within(branch).queryByText('Default')).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('adds a gateway from a device that is not one yet, with its public address', async () => {
    const u = userEvent.setup();
    const { gatewayPuts } = render({ role: 'admin' });
    await gatewayRow('Branch');
    await u.type(
      await screen.findByLabelText(/public address and port/i, { selector: 'input, textarea, select' }),
      'spare.example.org:51820'
    );
    await u.click(screen.getByRole('button', { name: 'Add a gateway' }));
    await waitFor(() => expect(gatewayPuts).toEqual([{ node_id: 'node-spare', endpoint: 'spare.example.org:51820' }]));
  });

  it('refuses an invalid gateway endpoint before any request is sent', async () => {
    const u = userEvent.setup();
    const { gatewayPuts } = render({ role: 'admin' });
    await gatewayRow('Branch');
    await u.type(
      await screen.findByLabelText(/public address and port/i, { selector: 'input, textarea, select' }),
      'not an endpoint'
    );
    await u.click(screen.getByRole('button', { name: 'Add a gateway' }));
    expect(await screen.findByText('Write an address and a port, like gw.example.org:51820.')).toBeInTheDocument();
    expect(gatewayPuts).toEqual([]);
  });

  it('makes another gateway the default; the default itself offers no such button', async () => {
    const u = userEvent.setup();
    const { calls } = render({ role: 'admin' });
    const hq = await gatewayRow('HQ Gateway');
    expect(within(hq).queryByRole('button', { name: /default/i })).not.toBeInTheDocument();
    await u.click(within(await gatewayRow('Branch')).getByRole('button', { name: 'Make default: Branch' }));
    await waitFor(() => expect(calls).toContain('PUT /api/devices/gateways/node-gw2/default'));
  });

  it('asks before removing a gateway, and says how many devices still use it when refused', async () => {
    const u = userEvent.setup();
    const { calls } = render({
      role: 'admin',
      deleteAnswer: { status: 409, body: { code: 'profile_gateway_serves_devices', devices: 2, error: 'x' } }
    });
    await u.click(within(await gatewayRow('Branch')).getByRole('button', { name: 'Remove Branch' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Branch as a gateway?' });
    expect(
      within(dialog).getByText(
        'The device stays on the network. It stops accepting phones and computers that use the WireGuard app.'
      )
    ).toBeInTheDocument();
    await u.click(within(dialog).getByRole('button', { name: 'Remove gateway' }));
    await waitFor(() => expect(calls).toContain('DELETE /api/devices/gateways/node-gw2'));
    expect(
      await screen.findByText(
        'Branch still serves 2 devices. Move them to another gateway from Devices, and remove passes. Then remove the gateway.'
      )
    ).toBeInTheDocument();
  });

  it('says to hand the default on first when the default cannot be removed', async () => {
    const u = userEvent.setup();
    render({ role: 'admin', deleteAnswer: { status: 409, body: { code: 'profile_gateway_is_default', error: 'x' } } });
    await u.click(within(await gatewayRow('HQ Gateway')).getByRole('button', { name: 'Remove HQ Gateway' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove HQ Gateway as a gateway?' });
    await u.click(within(dialog).getByRole('button', { name: 'Remove gateway' }));
    expect(
      await screen.findByText(
        'New devices join through HQ Gateway. Make another gateway the default first, then remove it.'
      )
    ).toBeInTheDocument();
  });

  it('says what to do when the organization has no gateway yet', async () => {
    render({ role: 'admin', gateways: [] });
    expect(await screen.findByText('No gateway yet: add one to connect phones and computers.')).toBeInTheDocument();
  });

  it('a user who may not manage gateways sees them, is told who may, and gets no buttons', async () => {
    render({ role: 'user' });
    await gatewayRow('Branch');
    expect(
      screen.getByText(/only a platform administrator or an administrator can manage gateways/i)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add a gateway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /default$/ })).not.toBeInTheDocument();
  });

  it('labels the gateways table in Italian', async () => {
    await setLanguage('it');
    try {
      render({ role: 'admin' });
      const row = await gatewayRow('Branch', 'Gateway');
      expect(within(row).getByText('Mai')).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: 'Rendi predefinito: Branch' })).toBeInTheDocument();
      expect(within(await gatewayRow('HQ Gateway', 'Gateway')).getByText('Predefinito')).toBeInTheDocument();
    } finally {
      await setLanguage('en');
    }
  });

  it('the regulated profile does not claim plausible deniability', async () => {
    const { container } = render();
    await screen.findByDisplayValue('300');
    expect(container.textContent ?? '').not.toMatch(/deniab|negabilit/i);
    expect(screen.getByText(/Only the platform administrator can change this level/i)).toBeInTheDocument();
  });

  it('shows the ways to connect, and an administrator switches them on and off', async () => {
    const u = userEvent.setup();
    const { accessPuts } = render({ role: 'admin' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Ways to connect' })).toBeInTheDocument();
    const wss = await screen.findByRole('switch', { name: /Networks that block VPNs \(port 443\)/ });
    const awg = screen.getByRole('switch', { name: /Networks that recognize VPNs \(AmneziaWG\)/ });
    expect(wss).toBeChecked();
    expect(awg).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Regenerate the parameters' })).toBeNull();

    await u.click(awg);
    await waitFor(() => expect(accessPuts).toEqual([{ wireguard_wss: true, amneziawg: true, vless: false }]));
    expect(await screen.findByText(/AmneziaWG is on\. The secret parameters were created/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Regenerate the parameters' })).toBeInTheDocument();

    await u.click(wss);
    await waitFor(() => expect(accessPuts[1]).toEqual({ wireguard_wss: false, amneziawg: true, vless: false }));
  });

  it('warns that AmneziaWG devices must import their profile again before regenerating', async () => {
    const u = userEvent.setup();
    const { calls } = render({
      role: 'owner',
      access: { wireguard_wss: false, amneziawg: true, amneziawg_ready: true }
    });
    await u.click(await screen.findByRole('button', { name: 'Regenerate the parameters' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/download a new file and import it in the app/)).toBeInTheDocument();
    expect(calls.some((c) => c.includes('regenerate'))).toBe(false);

    await u.click(within(dialog).getByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(calls).toContain('POST /api/organizations/org-a/access-methods/regenerate'));
    expect(await screen.findByText('Settings regenerated. 2 devices have to download a new file.')).toBeInTheDocument();
  });

  it('leaves the switches to an owner or administrator', async () => {
    render({ role: 'member' });
    const wss = await screen.findByRole('switch', { name: /Networks that block VPNs/ });
    expect(wss).toBeDisabled();
    expect(screen.getByRole('switch', { name: /Networks that recognize VPNs/ })).toBeDisabled();
    expect(
      screen.getByText(/Only the organization owner or an administrator can change the ways to connect/)
    ).toBeInTheDocument();
  });

  it('is written in Italian too', async () => {
    await setLanguage('it');
    try {
      render({ role: 'admin' });
      expect(await screen.findByRole('heading', { level: 2, name: 'Modi di collegarsi' })).toBeInTheDocument();
      expect(
        await screen.findByRole('switch', { name: /Reti che riconoscono le VPN \(AmneziaWG\)/ })
      ).toBeInTheDocument();
    } finally {
      await setLanguage('en');
    }
  });
});
