import { QueryClientProvider } from '@tanstack/react-query';
import commands from '../../i18n/locales/en/command.json';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import { queryKeys } from '../../services/queries/keys';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { ShellProvider } from '../shell';
import { FOLDERS, SETTINGS_FOLDERS, settingsPath } from './settings/cards';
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
    loginWithPasskey: async () => user,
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

function Where() {
  const { pathname, hash } = useLocation();
  return <p data-testid="where">{pathname + hash}</p>;
}

interface RenderOptions {
  putStatus?: number;
  role?: string;
  nodes?: unknown[];
  gateways?: unknown[];
  deleteAnswer?: { status: number; body: unknown };
  withOrg?: boolean;
  modulesFail?: boolean;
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
  path = '/settings',
  access = { wireguard_wss: true, amneziawg: false, amneziawg_ready: false }
}: RenderOptions = {}) {
  let accessNow = access;
  const accessPuts: unknown[] = [];
  const puts: unknown[] = [];
  const gatewayPuts: unknown[] = [];
  const calls: string[] = [];
  const server = { organizationAway: false };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method !== 'GET') calls.push(`${method} ${url}`);
      if (url === '/api/organizations/org-a' && method === 'GET' && server.organizationAway)
        return json({ error: 'Bad gateway' }, 502);
      if (url === '/api/connect-keys') {
        return method === 'POST' ? json({ key: { name: 'Panel', key: 'nnk_shown_once' } }, 201) : json({ keys: [] });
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
      if (url === '/api/split-dns') return json({ devices: [] });
      if (url === '/api/organizations/org-a') {
        return json({
          organization: {
            id: 'org-a',
            name: 'A',
            slug: 'a',
            default_policy: 'deny',
            max_netmap_staleness_seconds: 300,
            profile: 'regulated',
            search_domain: ''
          }
        });
      }
      if (url === '/api/organizations/org-a/modules' && modulesFail) return json({ error: 'boom' }, 500);
      if (url === '/api/organizations/org-a/modules') return json({ modules: [{ module_id: 'nuke', enabled: false }] });
      if (url === '/api/stand-in') return json({ on: false, prepared: false });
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
              <Route path="/settings/:card" element={<SettingsRoute />} />
              <Route path="*" element={null} />
            </Routes>
            <Where />
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
  return { ...result, puts, gatewayPuts, calls, accessPuts, client, server };
}

/** The row of the gateways table that names `name`. */
async function gatewayRow(name: string, table = 'Gateways'): Promise<HTMLElement> {
  const found = await screen.findByRole('table', { name: table });
  // The name cell, not the button labels that also carry the name for a screen reader.
  return (await within(found).findByText(name, { selector: 'td > span' })).closest('tr') as HTMLElement;
}

describe('SettingsRoute', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('opens on five folders, every entry once with its state, and passes axe', async () => {
    const { container } = render({ role: 'super-admin' });
    expect(await screen.findByRole('link', { name: 'Gateways HQ Gateway' })).toHaveAttribute(
      'href',
      '/settings/gateway'
    );
    expect(await screen.findByRole('link', { name: 'Offline operation 5 minutes' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Security profile Strict' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Survival mode Off' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'DNS filtering Gateway required' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Connection protocols 1 active' })).toBeInTheDocument();
    expect(screen.getAllByRole('list').map((list) => list.getAttribute('aria-labelledby'))).toHaveLength(
      FOLDERS.length
    );
    const entries = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(entries).toEqual(Object.values(SETTINGS_FOLDERS).flatMap((cards) => cards.map(settingsPath)));
    await expectNoAxeViolations(container);
  });

  it("says that a gateway is missing, or isn't responding", async () => {
    const { unmount } = render({ role: 'admin', gateways: [] });
    expect(await screen.findByRole('link', { name: 'Gateways None' })).toBeInTheDocument();
    unmount();
    render({ role: 'admin', gateways: [{ ...GATEWAYS[0], online: false }] });
    expect(await screen.findByRole('link', { name: "Gateways HQ Gateway isn't responding" })).toBeInTheDocument();
  });

  it('shows how strict the organization is and which features that leaves', async () => {
    const { container } = render({ path: '/settings/level' });
    expect(await screen.findByText('Strict')).toBeInTheDocument();
    expect(await screen.findByText('Nero Nuke')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('saves the number alone, so that an old page cannot put anything else back', async () => {
    const u = userEvent.setup();
    const { puts } = render({ path: '/settings/alone' });
    const input = await screen.findByDisplayValue('300');
    const save = screen.getByRole('button', { name: 'Save: Offline operation time (seconds)' });
    expect(save).toBeDisabled();
    await u.clear(input);
    await u.type(input, '600');
    expect(screen.getByText('Unsaved changes: Offline operation time (seconds)')).toBeInTheDocument();
    await u.click(save);
    await waitFor(() => expect(puts).toEqual([{ max_netmap_staleness_seconds: 600 }]));
  });

  it('refuses to save, and calls nothing, when the session has no organization', async () => {
    const { calls } = render({ withOrg: false });
    expect(await screen.findByText(/Your session isn't linked to an organization/i)).toBeInTheDocument();
    const urls = (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([u]) => u);
    expect(urls.some((u) => u.includes('org-default'))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('shows an error with retry when the feature list cannot be loaded', async () => {
    render({ modulesFail: true, path: '/settings/level' });
    expect(await screen.findByText("Couldn't load the features")).toBeInTheDocument();
  });

  it('has the tree beside an entry, lands on what is chosen there, and calls it what the search calls it', async () => {
    const u = userEvent.setup();
    render({ role: 'super-admin', path: '/settings/admission' });
    for (const card of ['level', 'own', 'order', 'gateway', 'signed'] as const) {
      const { title } = commands.cards[card];
      const tree = await screen.findByRole('navigation', { name: 'Settings sections' });
      await u.click(within(tree).getByRole('link', { name: title }));
      expect(screen.getByRole('region', { name: title })).toHaveFocus();
      expect(within(tree).getByRole('link', { name: title })).toHaveAttribute('aria-current', 'page');
      expect(await screen.findByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    }
    await u.click(screen.getByRole('link', { name: 'All settings' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Devices' })).toBeInTheDocument();
  });

  it.each([
    ['/settings#gateway', '/settings/gateway'],
    ['/settings#modules', '/settings/level'],
    ['/settings#telegram', '/alerts/where'],
    ['/settings#watch', '/alerts/where'],
    ['/settings#alerts', '/alerts/where'],
    ['/settings#policy', '/acls'],
    ['/settings#nothing', '/settings'],
    ['/settings/nothing', '/settings'],
    // Only for whoever runs the platform.
    ['/settings/connection', '/settings'],
    ['/settings/survival', '/settings']
  ])('leads %s to %s', async (path, to) => {
    render({ role: 'admin', path });
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent(new RegExp(`^${to}$`)));
  });

  it('gives a way on when there is no gateway for the filter, and no device for a gateway', async () => {
    const u = userEvent.setup();
    render({ role: 'admin', path: '/settings/filter', nodes: [gatewayNode, branchNode] });
    await u.click(await screen.findByRole('button', { name: 'Add gateway' }));
    expect(screen.getByTestId('where')).toHaveTextContent('/settings/gateway');
    expect(await screen.findByRole('button', { name: 'Add device' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add gateway' })).toBeNull();
  });

  it('says so when the caller may not change the settings', async () => {
    const u = userEvent.setup();
    render({ putStatus: 403, path: '/settings/alone' });
    await u.type(await screen.findByDisplayValue('300'), '0');
    await u.click(screen.getByRole('button', { name: 'Save: Offline operation time (seconds)' }));
    expect(
      await screen.findByText("Only the organization's owner or an administrator can change these settings.")
    ).toBeInTheDocument();
  });

  it('lists every gateway with its address, the default, the devices it serves and when it was last seen', async () => {
    const { container } = render({ path: '/settings/gateway', role: 'admin' });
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
    const { gatewayPuts } = render({ path: '/settings/gateway', role: 'admin' });
    await gatewayRow('Branch');
    await u.type(
      await screen.findByLabelText(/public address and port/i, { selector: 'input, textarea, select' }),
      'spare.example.org:51820'
    );
    await u.click(screen.getByRole('button', { name: 'Add gateway' }));
    await waitFor(() => expect(gatewayPuts).toEqual([{ node_id: 'node-spare', endpoint: 'spare.example.org:51820' }]));
  });

  it('refuses an invalid gateway endpoint before any request is sent', async () => {
    const u = userEvent.setup();
    const { gatewayPuts } = render({ path: '/settings/gateway', role: 'admin' });
    await gatewayRow('Branch');
    await u.type(
      await screen.findByLabelText(/public address and port/i, { selector: 'input, textarea, select' }),
      'not an endpoint'
    );
    await u.click(screen.getByRole('button', { name: 'Add gateway' }));
    expect(
      await screen.findByText('Enter an address and a port, for example gw.example.org:51820.')
    ).toBeInTheDocument();
    expect(gatewayPuts).toEqual([]);
  });

  it('makes another gateway the default; the default itself offers no such button', async () => {
    const u = userEvent.setup();
    const { calls } = render({ path: '/settings/gateway', role: 'admin' });
    const hq = await gatewayRow('HQ Gateway');
    expect(within(hq).queryByRole('button', { name: /default/i })).not.toBeInTheDocument();
    await u.click(within(await gatewayRow('Branch')).getByRole('button', { name: 'Set as default: Branch' }));
    await waitFor(() => expect(calls).toContain('PUT /api/devices/gateways/node-gw2/default'));
  });

  it('asks before removing a gateway, and says how many devices still use it when refused', async () => {
    const u = userEvent.setup();
    const { calls } = render({
      path: '/settings/gateway',
      role: 'admin',
      deleteAnswer: { status: 409, body: { code: 'profile_gateway_serves_devices', devices: 2, error: 'x' } }
    });
    await u.click(within(await gatewayRow('Branch')).getByRole('button', { name: 'Remove Branch' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove the gateway Branch?' });
    expect(
      within(dialog).getByText(
        'The device stays on the network but no longer accepts phones and computers with the WireGuard app.'
      )
    ).toBeInTheDocument();
    await u.click(within(dialog).getByRole('button', { name: 'Remove gateway' }));
    await waitFor(() => expect(calls).toContain('DELETE /api/devices/gateways/node-gw2'));
    expect(
      await screen.findByText(
        '2 devices still use Branch. Move them to another gateway from Devices and remove temporary access. Then remove the gateway.'
      )
    ).toBeInTheDocument();
  });

  it('says to hand the default on first when the default cannot be removed', async () => {
    const u = userEvent.setup();
    render({
      path: '/settings/gateway',
      role: 'admin',
      deleteAnswer: { status: 409, body: { code: 'profile_gateway_is_default', error: 'x' } }
    });
    await u.click(within(await gatewayRow('HQ Gateway')).getByRole('button', { name: 'Remove HQ Gateway' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove the gateway HQ Gateway?' });
    await u.click(within(dialog).getByRole('button', { name: 'Remove gateway' }));
    expect(
      await screen.findByText('HQ Gateway is the default gateway. Set another one as default first, then remove it.')
    ).toBeInTheDocument();
  });

  it('says what to do when the organization has no gateway yet', async () => {
    render({ path: '/settings/gateway', role: 'admin', gateways: [] });
    expect(await screen.findByText('No gateways. Add one to connect phones and computers.')).toBeInTheDocument();
  });

  it('a user who may not manage gateways sees them, is told who may, and gets no buttons', async () => {
    render({ path: '/settings/gateway', role: 'user' });
    await gatewayRow('Branch');
    expect(
      screen.getByText(/only a platform administrator or an administrator can manage gateways/i)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add gateway' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /default$/ })).not.toBeInTheDocument();
  });

  it('labels the gateways table in Italian', async () => {
    await setLanguage('it');
    try {
      render({ path: '/settings/gateway', role: 'admin' });
      const row = await gatewayRow('Branch', 'Gateway');
      expect(within(row).getByText('Mai')).toBeInTheDocument();
      expect(within(row).getByRole('button', { name: 'Imposta come predefinito: Branch' })).toBeInTheDocument();
      expect(within(await gatewayRow('HQ Gateway', 'Gateway')).getByText('Predefinito')).toBeInTheDocument();
    } finally {
      await setLanguage('en');
    }
  });

  it('the regulated profile does not claim plausible deniability', async () => {
    const { container } = render({ path: '/settings/level' });
    await screen.findByText('Strict');
    expect(container.textContent ?? '').not.toMatch(/deniab|negabilit/i);
    expect(screen.getByText(/Only the platform administrator can change the profile/i)).toBeInTheDocument();
  });

  it('shows the ways to connect, and an administrator switches them on and off', async () => {
    const u = userEvent.setup();
    const { accessPuts } = render({ path: '/settings/methods', role: 'admin' });
    expect(await screen.findByRole('heading', { level: 2, name: 'Connection protocols' })).toBeInTheDocument();
    const wss = await screen.findByRole('switch', { name: /HTTPS \(port 443\)/ });
    const awg = screen.getByRole('switch', { name: 'Obfuscated (AmneziaWG)' });
    expect(wss).toBeChecked();
    expect(awg).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Regenerate parameters' })).toBeNull();

    await u.click(awg);
    await waitFor(() => expect(accessPuts).toEqual([{ wireguard_wss: true, amneziawg: true, vless: false }]));
    expect(await screen.findByText(/The secret parameters were generated and gateways get/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Regenerate parameters' })).toBeInTheDocument();

    await u.click(wss);
    await waitFor(() => expect(accessPuts[1]).toEqual({ wireguard_wss: false, amneziawg: true, vless: false }));
  });

  it('warns that AmneziaWG devices must import their profile again before regenerating', async () => {
    const u = userEvent.setup();
    const { calls } = render({
      path: '/settings/methods',
      role: 'owner',
      access: { wireguard_wss: false, amneziawg: true, amneziawg_ready: true }
    });
    await u.click(await screen.findByRole('button', { name: 'Regenerate parameters' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/download a new file and import it in the app/)).toBeInTheDocument();
    expect(calls.some((c) => c.includes('regenerate'))).toBe(false);

    await u.click(within(dialog).getByRole('button', { name: 'Regenerate' }));
    await waitFor(() => expect(calls).toContain('POST /api/organizations/org-a/access-methods/regenerate'));
    expect(
      await screen.findByText('Parameters regenerated. 2 devices have to download a new file.')
    ).toBeInTheDocument();
  });

  it('leaves the switches to an owner or administrator', async () => {
    render({ path: '/settings/methods', role: 'member' });
    const wss = await screen.findByRole('switch', { name: /HTTPS \(port 443\)/ });
    expect(wss).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Obfuscated (AmneziaWG)' })).toBeDisabled();
    expect(screen.getByText(/the organization's owner or an administrator can change/)).toBeInTheDocument();
  });

  it('is written in Italian too', async () => {
    await setLanguage('it');
    try {
      render({ path: '/settings/methods', role: 'admin' });
      expect(await screen.findByRole('heading', { level: 2, name: 'Protocolli di connessione' })).toBeInTheDocument();
      expect(await screen.findByRole('switch', { name: 'Offuscato (AmneziaWG)' })).toBeInTheDocument();
    } finally {
      await setLanguage('en');
    }
  });

  /** What the window does when it gets the focus again while the server restarts. */
  async function readAgainAndFail({ client, server }: ReturnType<typeof render>) {
    server.organizationAway = true;
    await act(() => client.refetchQueries({ queryKey: queryKeys.organization('org-a') }));
  }

  it('keeps an open card, with what was typed, when the organization cannot be read again', async () => {
    const u = userEvent.setup();
    const page = render({ path: '/settings/ending', role: 'owner' });
    const field = () => screen.getByRole('textbox', { name: /domain|ending/i });
    await u.type(await screen.findByRole('textbox', { name: /domain|ending/i }), 'home.example');

    await readAgainAndFail(page);

    expect(await screen.findByText("Couldn't load the settings")).toBeInTheDocument();
    expect(field()).toHaveValue('home.example');

    page.server.organizationAway = false;
    await u.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("Couldn't load the settings")).toBeNull());
    expect(field()).toHaveValue('home.example');
  });

  it('keeps the dialog that shows a new API key once when the organization cannot be read again', async () => {
    const u = userEvent.setup();
    const page = render({ path: '/settings/programs', role: 'admin' });
    await u.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    await u.type(within(dialog).getByLabelText(/^Program name/), 'Panel');
    await u.click(within(dialog).getByRole('checkbox', { name: /Read devices/ }));
    await u.click(within(dialog).getByRole('button', { name: 'Create API key' }));
    expect(await screen.findByText('nnk_shown_once')).toBeInTheDocument();

    await readAgainAndFail(page);

    await waitFor(() => expect(page.client.getQueryState(queryKeys.organization('org-a'))?.status).toBe('error'));
    expect(screen.getByText('nnk_shown_once')).toBeInTheDocument();
  });
});
