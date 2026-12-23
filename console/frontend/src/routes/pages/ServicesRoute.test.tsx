import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import type { NetworkService, ServiceAccess } from '../../services/queries/services';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import ServicesRoute from './ServicesRoute';

const NODES = [
  { id: 'n-nas', name: 'nas', overlay_ipv4: '100.64.0.2' },
  { id: 'n-tv', name: 'tv', overlay_ipv4: '100.64.0.3' },
  { id: 'n-home', name: 'homebox', overlay_ipv4: '100.64.0.4', lan_networks: ['192.168.1.0/24'] }
];
const MEMBERS = [{ user_id: 'u-anna', username: 'anna', role: 'member' }];

const access = (extra: Partial<ServiceAccess>): ServiceAccess => ({
  id: 'acc-1',
  subject: 'user',
  user_id: 'u-anna',
  node_id: null,
  username: 'anna',
  device_name: null,
  expires_at: null,
  devices: 1,
  devices_open: 1,
  kept_out_by_rule: null,
  other_subnet: false,
  ...extra
});

const PHOTOS: NetworkService = {
  id: 'svc-1',
  node_id: 'n-nas',
  name: 'Photos',
  description: '',
  kind: 'web',
  protocol: 'TCP',
  port: 2342,
  requestable: true,
  device_name: 'nas',
  address: '100.64.0.2',
  device_blocked: false,
  access: [],
  requests: []
};

let services: NetworkService[];
let refuse: { status: number; body: unknown } | null;
let sent: Array<{ method: string; path: string; body: unknown }>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  services = [];
  refuse = null;
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return refuse ? json(refuse.body, refuse.status) : json({});
      }
      if (path === '/services') return json({ services });
      if (path.startsWith('/nodes')) return json({ nodes: NODES, total: NODES.length });
      // As the server does: the accounts are a platform administrator's, the members their organisation's.
      if (path.startsWith('/users')) return json({ error: 'Forbidden' }, 403);
      if (path === '/organizations/org-1/members') return json({ members: MEMBERS });
      return json({ error: 'not found' }, 404);
    })
  );
});

afterEach(() => vi.unstubAllGlobals());

function renderPage(orgRole = 'admin') {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const auth = {
    user: { id: 'u-me', username: 'me', role: 'user', org_role: orgRole, organization_id: 'org-1' }
  } as unknown as AuthValue;
  return renderUI(
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ServicesRoute />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

async function choose(field: RegExp, option: string) {
  await userEvent.click(screen.getByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

describe('ServicesRoute', () => {
  it('adds a service with its usual port and the first person', async () => {
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a service' }));
    await choose(/What is it/, 'Shared folder (Windows, SMB)');
    await choose(/On which device/, 'nas');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Family files');
    await choose(/Who may use it/, 'anna (person)');
    await choose(/For how long/, '1 week');
    expect(screen.getByText(/only the people you choose/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({
      method: 'POST',
      path: '/services',
      body: {
        node_id: 'n-nas',
        name: 'Family files',
        description: '',
        kind: 'files_smb',
        protocol: 'TCP',
        port: 445,
        requestable: false,
        access: [{ subject: 'user', id: 'u-anna', minutes: 7 * 24 * 60 }]
      }
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('adds a printer of the home network, and lets the server choose the port of the device', async () => {
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a service' }));
    await choose(/What is it/, 'Printer');
    await choose(/On which device/, 'nas');
    expect(screen.getByText(/does not open its home network/)).toBeInTheDocument();
    await choose(/On which device/, 'homebox');
    expect(screen.queryByText(/does not open its home network/)).toBeNull();
    await userEvent.type(screen.getByRole('textbox', { name: /address in the home network/ }), '192.168.1.50');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Printer');
    expect(screen.getByText(/opens only this one thing/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toEqual({
      node_id: 'n-home',
      name: 'Printer',
      description: '',
      kind: 'printer',
      protocol: 'TCP',
      requestable: false,
      lan_host: '192.168.1.50',
      lan_port: 631,
      access: []
    });
  });

  it('proposes the port of Windows for the screen of a computer that is not in the network', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a service' }));
    await choose(/What is it/, 'Remote desktop');
    await choose(/On which device/, 'homebox');
    expect(screen.getByText('Port 7610')).toBeInTheDocument();
    await choose(/Where is it/, 'Elsewhere in its home network, such as a printer');
    expect(screen.getByText('Port 3389')).toBeInTheDocument();
  });

  it('says where a thing of the home network is, and when it does not answer', async () => {
    services = [
      { ...PHOTOS, name: 'Printer', kind: 'printer', lan_host: '192.168.1.50', lan_port: 631, lan_state: 'no_answer' }
    ];
    renderPage();
    expect(await screen.findByText('192.168.1.50:631, through nas')).toBeInTheDocument();
    expect(screen.getByText(/It does not answer/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Change Printer' }));
    const address = screen.getByRole('textbox', { name: /address in the home network/ });
    await userEvent.clear(address);
    await userEvent.type(address, '192.168.1.51');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', body: { lan_host: '192.168.1.51', lan_port: 631 } });
    expect(sent[0]?.body).not.toHaveProperty('port');
  });

  it('keeps the dialog open and says why when the port is taken', async () => {
    refuse = { status: 409, body: { error: 'taken', code: 'port_has_service' } };
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add a service' }));
    await choose(/What is it/, 'Web page');
    await choose(/On which device/, 'nas');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Photos');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(/already has a service/)).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('says who gets in, and what keeps the others out', async () => {
    const out = { devices_open: 0 };
    services = [
      {
        ...PHOTOS,
        access: [
          access({ id: 'a1' }),
          access({ id: 'a2', username: 'bruno', ...out, devices: 0 }),
          access({ id: 'a3', username: 'carla', ...out, kept_out_by_rule: { id: 'r', description: 'No guests' } }),
          access({ id: 'a4', username: 'dino', ...out, other_subnet: true })
        ]
      }
    ];
    const { container } = renderPage();
    const line = async (name: string) => (await screen.findByText(name)).closest('li') as HTMLElement;
    expect(await line('anna')).toHaveTextContent(/^annano end$/);
    expect(await line('bruno')).toHaveTextContent('No device is known to be theirs');
    expect(await line('carla')).toHaveTextContent('Kept out by the rule “No guests”');
    expect(await line('dino')).toHaveTextContent('another sub-network');
    await expectNoAxeViolations(container);
  });

  it('takes somebody off after asking', async () => {
    services = [{ ...PHOTOS, access: [access({})] }];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Take anna off Photos' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take off' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/services/svc-1/access/acc-1' });
  });

  it('answers a request', async () => {
    const request = { id: 'req-1', user_id: 'u-anna', username: 'anna', minutes: 1440, reason: 'For the album' };
    services = [{ ...PHOTOS, requests: [{ ...request, created_at: new Date().toISOString(), devices: 1 }] }];
    renderPage();
    expect(await screen.findByText('anna asks to use Photos for 1 day')).toBeInTheDocument();
    expect(screen.getByText('«For the album»')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Let anna into Photos' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ method: 'POST', path: '/services/requests/req-1/approve' }));
  });

  it('shows an auditor the services and nothing to press', async () => {
    services = [{ ...PHOTOS, access: [access({})] }];
    renderPage('auditor');
    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
