import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { HERE } from '../../i18n/hours';
import { createQueryClient } from '../../services/queries/client';
import type { Door, DoorCertificate, NetworkService, ServiceAccess } from '../../services/queries/services';
import { actionButtons, expectNoAxeViolations, renderUI } from '../../test/harness';
import ServicesRoute from './ServicesRoute';

const NODES = [
  { id: 'n-nas', name: 'nas', overlay_ipv4: '100.64.0.2', dns_name: 'nas.casa.neronet' },
  { id: 'n-tv', name: 'tv', overlay_ipv4: '100.64.0.3' },
  { id: 'n-home', name: 'homebox', overlay_ipv4: '100.64.0.4', lan_networks: ['192.168.7.0/24'], lan_wakes: true }
];
const seenAt = (address: string) => [{ ip_address: address, port: 51820, is_stun_discovered: true }];
/** Three devices that agreed to open their whole network. The first two are in one place, all three have the same addresses. */
const WHOLE = [
  { name: 'casa-server', at: '198.51.100.7' },
  { name: 'casa-mini', at: '198.51.100.7' },
  { name: 'nonni', at: '203.0.113.9' }
].map(({ name, at }, i) => ({
  id: `n-${name}`,
  name,
  overlay_ipv4: `100.64.0.${10 + i}`,
  lan_networks: ['192.168.7.0/24'],
  lan_whole: true,
  endpoints: seenAt(at)
}));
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

const CASA: NetworkService = {
  ...PHOTOS,
  id: 'svc-casa',
  node_id: 'n-casa-server',
  name: 'Casa',
  kind: 'network',
  protocol: 'ALL',
  port: null,
  device_name: 'casa-server',
  lan_network: '192.168.7.0/24',
  mapped_network: '100.112.7.0/24',
  lan_names: [{ name: 'nas', host: '192.168.7.60' }],
  carriers: [{ node_id: 'n-casa-server', name: 'casa-server', active: true, offers: true, beside: true, online: true }]
};

let nodes: unknown[];
let services: NetworkService[];
let door: Door | null;
let asked: unknown[];
let certificate: DoorCertificate | null;
let refuse: { status: number; body: unknown } | null;
let answer: unknown;
let sent: Array<{ method: string; path: string; body: unknown }>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const ORDERED: DoorCertificate = {
  on: true,
  authority: 'letsencrypt.org',
  name: '*.casa.example.com',
  records: [
    { type: 'CNAME', name: '_acme-challenge.casa.example.com', value: '_acme-challenge.neronet-1.dedyn.io' },
    { type: 'CAA', name: 'casa.example.com', flags: 0, tag: 'issue', value: 'letsencrypt.org; accounturi=x' }
  ],
  until: null,
  in_use: false,
  door_asked: true,
  problem: null,
  others: [],
  accepted: null,
  detail: null
};

beforeEach(() => {
  services = [];
  asked = [];
  door = null;
  certificate = null;
  nodes = NODES;
  refuse = null;
  answer = {};
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (refuse) return json(refuse.body, refuse.status);
        if (path === '/services/door/certificate') {
          certificate = method === 'DELETE' ? { on: false, authority: 'letsencrypt.org' } : ORDERED;
          return json({ ...certificate, token_forgotten: false }, method === 'POST' ? 201 : 200);
        }
        return json(answer);
      }
      if (path === '/groups') {
        const uses = { services: [], rules: [], unseen: false };
        return json({ groups: [{ id: 'agr-1', name: 'Family', description: '', members: [], uses }] });
      }
      if (path === '/services/open-requests') return json({ requests: asked });
      if (path === '/services') return json({ services });
      if (path === '/services/door' && door) return json(door);
      if (path === '/services/door/certificate' && certificate) return json(certificate);
      if (path === '/services/door/certificate/terms') {
        return json({ authority: 'letsencrypt.org', terms: 'https://letsencrypt.org/terms.pdf' });
      }
      if (path.startsWith('/nodes')) return json({ nodes, total: nodes.length });
      // As the server does: the accounts are a platform administrator's, the members their organization's.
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
  const page = renderUI(
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ServicesRoute />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
  return { ...page, client };
}

async function choose(field: RegExp, option: string) {
  await userEvent.click(screen.getByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

/** Ticks one group, user or device under "Assign to". */
async function assign(name: string) {
  await userEvent.click(await screen.findByRole('checkbox', { name }));
}

describe('ServicesRoute', () => {
  it('adds a service with its usual port and the first person', async () => {
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Shared folder (Windows, SMB)');
    await choose(/^Device/, 'nas');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Family files');
    await assign('anna');
    await choose(/^Duration/, '1 week');
    expect(
      screen.getByText(/Only the users you choose will be able to use this port\. Everyone else loses access/)
    ).toBeInTheDocument();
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

  it('says why the button waits, and promises a usual port only when there is one', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
    expect(screen.getByText(/Fill in the required fields to continue/)).toBeInTheDocument();
    await choose(/^Type/, 'Other');
    expect(screen.getByText(/find it in the program.s guide/)).toBeInTheDocument();
  });

  it('adds a printer of the home network, and lets the server choose the port of the device', async () => {
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Printer');
    await choose(/^Device/, 'nas');
    expect(screen.getByText(/This device doesn't share its local network/)).toBeInTheDocument();
    await choose(/^Device/, 'homebox');
    expect(screen.queryByText(/This device doesn't share its local network/)).toBeNull();
    await userEvent.type(screen.getByRole('textbox', { name: /^Local address/ }), '192.168.7.60');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Printer');
    expect(
      screen.getByText(/Only the users you choose can open it\. The rest of the local network stays closed/)
    ).toBeInTheDocument();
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
      lan_host: '192.168.7.60',
      lan_port: 631,
      home_address: false,
      wake: false,
      access: []
    });
  });

  it('proposes the port of Windows for the screen of a computer that is not in the network', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Remote desktop');
    await choose(/^Device/, 'homebox');
    expect(screen.getByRole('spinbutton', { name: /^Port/ })).toHaveValue(7610);
    await choose(/^Location/, 'On its local network');
    expect(screen.getByRole('spinbutton', { name: /^Port/ })).toHaveValue(3389);
  });

  it('makes the name in the network from the name, until somebody writes another', async () => {
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Web page');
    await choose(/^Device/, 'nas');
    const label = screen.getByRole('textbox', { name: /^Network name/ });
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Foto di papà');
    expect(label).toHaveValue('foto-di-papa');
    expect(screen.getByText(/Opens as foto-di-papa\.casa\.neronet/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.clear(label);
    await userEvent.type(label, 'foto');
    refuse = { status: 409, body: { error: 'refused', code: 'dns_name_in_use' } };
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(/This name isn't available/)).toHaveAttribute('role', 'alert');
    expect(sent[0]?.body).toMatchObject({ name: 'Foto di papà', dns_label: 'foto' });
  });

  it('shows the name of a service to copy, keeps it when the service is renamed, and says who does not know it', async () => {
    services = [{ ...PHOTOS, dns_label: 'photos', host: 'photos.casa.neronet', outdated: ['gate'] }];
    renderPage();
    expect(await screen.findByText('photos.casa.neronet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /photos\.casa\.neronet|^Copy/ })).toBeInTheDocument();
    expect(screen.getByText(/Update NeroNet on gate/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit Photos' }));
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), ' of us');
    expect(screen.getByRole('textbox', { name: /^Network name/ })).toHaveValue('photos');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).not.toHaveProperty('dns_label');
  });

  it('says once, above the list, which devices do not hand on the names yet', async () => {
    services = [
      { ...PHOTOS, host: 'photos.casa.neronet', outdated: ['gate', 'nas'] },
      { ...PHOTOS, id: 'svc-2', name: 'Files', host: 'files.casa.neronet', outdated: ['gate'] },
      // Without a name of its own there is nothing to wait for.
      { ...PHOTOS, id: 'svc-3', name: 'Old', outdated: ['attic'] }
    ];
    renderPage();
    expect(await screen.findAllByText(/Update NeroNet on/)).toHaveLength(1);
    expect(screen.getByText(/Update NeroNet on gate, nas\. Until then/)).toBeInTheDocument();
  });

  it('shows a few of many people, and always whoever cannot get in', async () => {
    const people = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) =>
      access({
        id: `g-${name}`,
        username: `user-${name}`,
        devices: name === 'f' ? 0 : 1,
        devices_open: name === 'f' ? 0 : 1
      })
    );
    services = [{ ...PHOTOS, access: people }];
    renderPage();
    expect(await screen.findByText('user-c')).toBeInTheDocument();
    expect(screen.queryByText('user-d')).toBeNull();
    expect(screen.getByText('user-f')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show all (6)' }));
    expect(screen.getByText('user-d')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('user-d')).toBeNull();
  });

  it("says where a thing of the home network is, and when it isn't responding", async () => {
    services = [
      { ...PHOTOS, name: 'Printer', kind: 'printer', lan_host: '192.168.7.60', lan_port: 631, lan_state: 'no_answer' }
    ];
    renderPage();
    expect(await screen.findByText(/192\.168\.7\.60:631, through nas$/)).toBeInTheDocument();
    expect(screen.getByText(/Not responding\. Check that it's on/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit Printer' }));
    const address = screen.getByRole('textbox', { name: /^Local address/ });
    await userEvent.clear(address);
    await userEvent.type(address, '192.168.7.51');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', body: { lan_host: '192.168.7.51', lan_port: 631 } });
    expect(sent[0]?.body).not.toHaveProperty('port');
  });

  it('has a sleeping computer of the home woken, and says how that stands', async () => {
    const pc = { ...PHOTOS, name: 'PC', node_id: 'n-home', lan_host: '192.168.7.20', lan_port: 3389 };
    services = [{ ...pc, wake: 'off' as const, lan_state: 'no_answer' as const }];
    const { container } = renderPage();
    expect(await screen.findByText(/Not responding\. Check that it's on/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit PC' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Wake when opened' }));
    expect(screen.getByText(/cable connection, and Wake-on-LAN turned on in its settings/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    services = [{ ...pc, wake: 'ready' as const, lan_state: 'no_answer' as const }];
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ lan_host: '192.168.7.20', wake: true }));
    expect(await screen.findByText('Not responding')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Explanation: Not responding' })).toBeInTheDocument();
    expect(screen.queryByText(/Not responding\. Check that it's on/)).not.toBeInTheDocument();
  });

  it.each(['unknown', 'unable'] as const)('says why a computer cannot be woken: %s', async (wake) => {
    services = [{ ...PHOTOS, lan_host: '192.168.7.20', lan_port: 3389, wake }];
    renderPage();
    expect(await screen.findByText(/Can't be woken/)).toBeInTheDocument();
  });

  it('lets a thing of the home network keep its name away from home, and says how to open it', async () => {
    const files = { ...PHOTOS, name: 'Files', kind: 'files_smb' as const, lan_host: '192.168.7.62', lan_port: 445 };
    services = [files];
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Files' }));
    const same = screen.getByRole('checkbox', { name: 'Same address at home and away' });
    expect(same).not.toBeChecked();
    await userEvent.type(screen.getByRole('textbox', { name: /^Shared folder/ }), 'NeroFS');
    await userEvent.click(same);
    expect(
      screen.getByText(/a domain name of yours that points to 192\.168\.7\.62 will also open it/i)
    ).toBeInTheDocument();
    await expectNoAxeViolations(container);
    services = [{ ...files, folder: 'NeroFS', home_address: true, home_address_waits: ['gate'] }];
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(sent[0]?.body).toMatchObject({ lan_host: '192.168.7.62', home_address: true, folder: 'NeroFS' })
    );
    expect(await screen.findByText(/points to 192\.168\.7\.62\. It works at home and away/)).toBeInTheDocument();
    await userEvent.click(screen.getByText('How to connect'));
    expect(screen.getByText('192.168.7.62/32')).toBeVisible();
    expect(
      screen.getByText(
        /enter smb:\/\/your-name\/NeroFS in Files or Finder.* enter \\\\your-name\\NeroFS in File Explorer/
      )
    ).toBeVisible();
    await expectNoAxeViolations(container);
    expect(screen.getByText(/Doesn't work away from home yet\. Update NeroNet on gate\./)).toBeInTheDocument();
  });

  it.each([
    [[], /isn't in the signed device list\. The network administrator needs to sign/],
    [
      ['gate'],
      /isn't in the signed device list\. Update NeroNet on gate, then have the network administrator sign the list again/
    ]
  ])('says when the signed list does not have the home address, with %j to update', async (waits, text) => {
    services = [{ ...PHOTOS, lan_host: '192.168.7.62', lan_port: 445, home_address: true, sign_again: { waits } }];
    renderPage();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it.each([
    [409, 'port_has_service', /already has a service/],
    [403, 'administrators_only', /^No changes were made\. Your role doesn't allow it\. Ask an administrator/]
  ])('keeps the dialog open and says why when the answer is %s %s', async (status, code, why) => {
    refuse = { status, body: { error: 'refused', code } };
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Web page');
    await choose(/^Device/, 'nas');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Photos');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText(why)).toHaveAttribute('role', 'alert');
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
    expect(await line('anna')).toHaveTextContent(/^annano expiration$/);
    expect(await line('bruno')).toHaveTextContent('Unknown device');
    expect(await line('carla')).toHaveTextContent('Blocked by the rule “No guests”');
    expect(await line('dino')).toHaveTextContent('Blocked: the device is in another network segment');
    await expectNoAxeViolations(container);
  });

  it('takes somebody off after asking', async () => {
    services = [{ ...PHOTOS, access: [access({})] }];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: "Revoke anna's access to Photos" }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/services/svc-1/access/acc-1' });
  });

  it('lets a whole group in', async () => {
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
    await choose(/^Type/, 'Web page');
    await choose(/^Device/, 'nas');
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Photos');
    await assign('Family');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toMatchObject({ access: [{ subject: 'group', id: 'agr-1' }] });
  });

  it('shows a group, and says so when a person taken off still gets in through one', async () => {
    const family = {
      id: 'acc-2',
      subject: 'group' as const,
      user_id: null,
      username: null,
      devices: 0,
      devices_open: 0
    };
    services = [{ ...PHOTOS, access: [access({}), access({ ...family, group_id: 'agr-1', group_name: 'Family' })] }];
    renderPage();
    const line = (await screen.findByText('Group Family')).closest('li') as HTMLElement;
    expect(line).toHaveTextContent('This group has no devices.');

    answer = { still_in: [{ id: 'agr-1', name: 'Family' }] };
    await userEvent.click(screen.getByRole('button', { name: "Revoke anna's access to Photos" }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('anna still has access to Photos through: Family.')).toBeInTheDocument();
  });

  it('lets somebody in on days and hours', async () => {
    services = [PHOTOS];
    const { container } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Grant access ?: Photos/ }));
    await assign('anna');
    await choose(/^Schedule/, 'Custom');
    expect(screen.getByRole('button', { name: 'Friday', pressed: true })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Saturday', pressed: false }));
    await userEvent.click(screen.getByRole('button', { name: 'Monday' }));
    fireEvent.change(screen.getByLabelText(/^From/), { target: { value: '18:00' } });
    fireEvent.change(screen.getByLabelText(/^To/), { target: { value: '06:00' } });
    expect(screen.getByText('Until 6:00 the next day')).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Grant access' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.body).toEqual({
      access: [
        {
          subject: 'user',
          id: 'u-anna',
          minutes: 7 * 24 * 60,
          hours: { days: [2, 3, 4, 5, 6], from: '18:00', to: '06:00' },
          time_zone: HERE
        }
      ]
    });
  });

  it('keeps the last day, without which nobody would ever get in', async () => {
    services = [PHOTOS];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Grant access ?: Photos/ }));
    await assign('anna');
    await choose(/^Schedule/, 'Custom');
    for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      await userEvent.click(screen.getByRole('button', { name: day }));
    }
    expect(screen.getByRole('button', { name: 'Friday', pressed: true })).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows the hours of somebody, and that they rest now without calling it a fault', async () => {
    const hours = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00', time_zone: HERE };
    services = [{ ...PHOTOS, access: [access({ hours, outside_hours: true, devices_open: 0 })] }];
    renderPage();
    expect(await screen.findByText('Mon-Fri 9:00-17:00')).toBeInTheDocument();
    expect(screen.getByText('Closed now')).toBeInTheDocument();
    expect(screen.queryByText(/Blocked by an access rule/)).toBeNull();
  });

  it('answers a request with hours', async () => {
    services = [
      {
        ...PHOTOS,
        requests: [
          {
            id: 'req-1',
            user_id: 'u-anna',
            username: 'anna',
            minutes: 60,
            reason: '',
            created_at: '2026-12-01',
            devices: 1
          }
        ]
      }
    ];
    renderPage();
    await screen.findByRole('button', { name: /^Approve anna/ });
    await choose(/^Schedule/, 'Custom');
    await userEvent.click(screen.getByRole('button', { name: /^Approve anna/ }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      path: '/services/requests/req-1/approve',
      body: { hours: { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' }, time_zone: HERE }
    });
  });

  it('answers a request', async () => {
    const request = { id: 'req-1', user_id: 'u-anna', username: 'anna', minutes: 1440, reason: 'For the album' };
    services = [{ ...PHOTOS, requests: [{ ...request, created_at: new Date().toISOString(), devices: 1 }] }];
    renderPage();
    expect(await screen.findByText('anna, Photos for 1 day')).toBeInTheDocument();
    expect(screen.getByText('For the album').parentElement).toHaveTextContent('«For the album»');
    await userEvent.click(screen.getByRole('button', { name: 'Approve anna for Photos' }));
    await waitFor(() => expect(sent[0]).toMatchObject({ method: 'POST', path: '/services/requests/req-1/approve' }));
  });

  it('shows what somebody asks for in their own words, also before there is any service', async () => {
    const wanted = '<b>Proxmox</b>';
    asked = [
      {
        id: 'orq-1',
        user_id: 'u-anna',
        username: 'anna',
        wanted,
        reason: 'To help',
        created_at: '2026-12-01T00:00:00Z'
      }
    ];
    renderPage();
    expect(await screen.findByText(`anna, “${wanted}”`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: `Reject anna: ${wanted}` }));
    await waitFor(() => expect(sent[0]).toMatchObject({ path: '/services/open-requests/orq-1/deny' }));
    await userEvent.click(screen.getByRole('button', { name: `Grant access to anna: ${wanted}` }));
    expect(await screen.findByRole('dialog', { name: 'Grant access to anna' })).toBeInTheDocument();
  });

  it('shows an auditor the services and nothing to press', async () => {
    services = [{ ...PHOTOS, access: [access({})] }];
    renderPage('auditor');
    expect(await screen.findByRole('heading', { name: 'Photos' })).toBeInTheDocument();
    expect(actionButtons()).toHaveLength(0);
  });

  describe('whole home networks', () => {
    const row = (name: string) => screen.findByRole('button', { name: new RegExp(`whole network .* of ${name}`) });

    it('says how to agree to it while no device has', async () => {
      renderPage();
      expect(await screen.findByText(/For the NeroNet server, see its guide/)).toBeInTheDocument();
    });

    it('opens the whole network of a device to a person, with a name for a thing in it', async () => {
      nodes = [...NODES, ...WHOLE];
      const { container } = renderPage();
      await userEvent.click(await row('casa-server'));
      expect(screen.getByText(/everything on this network, including devices without a password/)).toBeInTheDocument();
      expect(screen.queryByRole('combobox', { name: /^Site/ })).toBeNull();
      await userEvent.type(screen.getByRole('textbox', { name: /Site name/ }), 'Casa');
      await assign('anna');
      await choose(/^Duration/, '1 week');
      await userEvent.click(screen.getByRole('button', { name: 'Add name' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Name 1' }), 'nas');
      await userEvent.type(screen.getByRole('textbox', { name: 'Local address 1' }), '192.168.7.60');
      await userEvent.click(screen.getByRole('button', { name: 'Add name' })); // left empty: no name
      await expectNoAxeViolations(container);
      await userEvent.click(screen.getByRole('button', { name: 'Share' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent).toEqual([
        {
          method: 'POST',
          path: '/services',
          body: {
            node_id: 'n-casa-server',
            kind: 'network',
            lan_network: '192.168.7.0/24',
            name: 'Casa',
            description: '',
            requestable: false,
            lan_names: [{ name: 'nas', host: '192.168.7.60' }],
            access: [{ subject: 'user', id: 'u-anna', minutes: 10080 }]
          }
        }
      ]);
    });

    it('takes a device seen at the same address for the same place, and lets it stand by', async () => {
      nodes = [...NODES, ...WHOLE];
      services = [CASA];
      renderPage();
      await userEvent.click(await row('casa-mini'));
      expect(screen.getByRole('combobox', { name: /^Site/ })).toHaveTextContent('At the same site as Casa');
      await userEvent.click(screen.getByRole('button', { name: 'Add as standby' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent).toEqual([{ method: 'POST', path: '/services/svc-casa/devices', body: { node_id: 'n-casa-mini' } }]);
    });

    it('takes equal addresses elsewhere for another place', async () => {
      nodes = [...NODES, ...WHOLE];
      services = [CASA];
      renderPage();
      await userEvent.click(await row('nonni'));
      expect(screen.getByRole('combobox', { name: /^Site/ })).toHaveTextContent('At another site');
      expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled();
    });

    it('shows where the addresses are, what is wrong with a device, and who has to update', async () => {
      nodes = [...NODES, ...WHOLE];
      services = [
        {
          ...CASA,
          carriers: [
            { node_id: 'n-casa-server', name: 'casa-server', active: true, offers: true, beside: true, online: false },
            { node_id: 'n-casa-mini', name: 'casa-mini', active: false, offers: true, beside: true, online: true },
            { node_id: 'n-old', name: 'old-pc', active: false, offers: false, beside: true, online: true },
            { node_id: 'n-trip', name: 'laptop-away', active: false, offers: true, beside: false, online: true }
          ],
          access: [access({ devices_open: 0, outdated: ['cloud-gateway'] })]
        }
      ];
      const { container } = renderPage();
      const card = within(await screen.findByTestId('service-svc-casa'));
      expect(card.getByText('From outside, 192.168.7.x is 100.112.7.x.')).toBeInTheDocument();
      expect(card.getByText('100.112.7.60')).toBeInTheDocument();
      expect(card.getByText("casa-server isn't responding.")).toBeInTheDocument();
      expect(card.getByText('casa-mini is on standby.')).toBeInTheDocument();
      expect(card.getByText(/old-pc no longer shares its network/)).toBeInTheDocument();
      expect(card.getByText(/laptop-away can't take over/)).toBeInTheDocument();
      expect(card.getByText(/Blocked until you update NeroNet on cloud-gateway/)).toBeInTheDocument();
      await expectNoAxeViolations(container);
      await userEvent.click(card.getByRole('button', { name: 'old-pc no longer shares Casa' }));
      expect(sent).toEqual([{ method: 'DELETE', path: '/services/svc-casa/devices/n-old', body: undefined }]);
    });

    it('changes the name of a place and of its things', async () => {
      services = [CASA];
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Edit Casa' }));
      await userEvent.click(screen.getByRole('button', { name: 'Remove the name nas' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]).toEqual({
        method: 'PUT',
        path: '/services/svc-casa',
        body: { name: 'Casa', description: '', requestable: true, lan_names: [] }
      });
    });
  });

  describe('pages over https', () => {
    const DOOR: Door = {
      node_id: null,
      name: null,
      ready: false,
      ending: 'casa.example.com',
      ending_public: true,
      devices: [{ id: 'n-nas', name: 'nas' }]
    };
    const OPEN: Door = { ...DOOR, node_id: 'n-nas', name: 'nas', ready: true };
    const KEY = 'ab'.repeat(32);
    const card = () => screen.findByTestId('door');

    it('says what is missing before a device can open them', async () => {
      door = { ...DOOR, ending: 'casa.neronet', ending_public: false };
      const { unmount } = renderPage();
      expect(within(await card()).getByText(/only in your network/)).toBeInTheDocument();
      expect(within(await card()).getByRole('link', { name: /Change suffix/ })).toHaveAttribute(
        'href',
        '/settings/ending'
      );
      expect(actionButtons(await card())).toEqual([]);
      unmount();
      door = { ...DOOR, devices: [] };
      renderPage();
      expect(await within(await card()).findByText(/No device has the program/)).toBeInTheDocument();
    });

    it('asks for the password to choose the device, and says who can read what passes', async () => {
      door = { ...DOOR, devices: [{ id: 'n-nas', name: 'nas', owner: 'anna' }] };
      const { container } = renderPage();
      await userEvent.click(within(await card()).getByRole('button', { name: /^Set up/ }));
      expect(within(await card()).getByText(/can read the traffic and act as the/)).toBeInTheDocument();
      // Also the only device is chosen by hand, seeing whose it is.
      expect(screen.getByRole('button', { name: 'Turn on HTTPS' })).toBeDisabled();
      await choose(/Which device|device/i, 'nas (anna)');
      await expectNoAxeViolations(container);
      refuse = { status: 400, body: { error: 'no', code: 'own_password_wrong' } };
      await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'secret');
      await userEvent.click(screen.getByRole('button', { name: 'Turn on HTTPS' }));
      expect(await screen.findByText('Incorrect password. Try again.')).toBeInTheDocument();
      expect(sent[0]).toEqual({
        method: 'PUT',
        path: '/services/door',
        body: { node_id: 'n-nas', current_password: 'secret' }
      });
      expect(screen.queryByText(/Nothing was changed/)).toBeNull();
    });

    it('says that a device has it which this administrator may not see, and when nobody is known for one', async () => {
      door = { ...DOOR, hidden: true };
      renderPage();
      expect(within(await card()).getByText(/A device you can't see serves these pages/)).toBeInTheDocument();
      await userEvent.click(within(await card()).getByRole('button', { name: /^Set up/ }));
      await choose(/^Device/, 'nas (unknown)');
    });

    it('closes them without a password', async () => {
      door = OPEN;
      renderPage();
      await userEvent.click(within(await card()).getByRole('button', { name: 'Turn off HTTPS' }));
      await waitFor(() => expect(sent[0]?.body).toEqual({ node_id: null }));
    });

    describe('the certificate', () => {
      const part = () => screen.findByTestId('certificate');

      it('is asked for after the terms, the token and the password, and says which records to make', async () => {
        door = OPEN;
        certificate = { on: false, authority: 'letsencrypt.org' };
        const { container } = renderPage();
        expect(within(await part()).getByText(/get a certificate from letsencrypt.org/)).toBeInTheDocument();
        await userEvent.click(screen.getByRole('button', { name: 'Get certificate' }));
        expect(await screen.findByRole('link', { name: 'Terms' })).toHaveAttribute(
          'href',
          'https://letsencrypt.org/terms.pdf'
        );
        await expectNoAxeViolations(container);
        await userEvent.type(
          screen.getByLabelText(/deSEC token/, { selector: 'input, textarea, select' }),
          ' a-token '
        );
        expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
        await userEvent.click(screen.getByRole('checkbox', { name: /I agree/ }));
        await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'secret');
        refuse = { status: 502, body: { error: 'no', code: 'desec_rights' } };
        await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
        expect(await within(await part()).findByText(/The token needs both/)).toBeInTheDocument();
        refuse = null;
        await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
        expect(await screen.findByText('_acme-challenge.neronet-1.dedyn.io')).toBeInTheDocument();
        expect(screen.getByText('letsencrypt.org; accounturi=x')).toBeInTheDocument();
        expect(screen.getByText(/Couldn't revoke your deSEC token/)).toBeInTheDocument();
        expect(sent[1]).toEqual({
          method: 'POST',
          path: '/services/door/certificate',
          body: { desec_token: 'a-token', agreed: true, current_password: 'secret' }
        });
      });

      it('says what is wrong, and lets records of the provider be accepted', async () => {
        door = OPEN;
        certificate = { ...ORDERED, problem: 'other_caa', others: ['issue pki.goog'] };
        renderPage();
        expect(await within(await part()).findByText(/Cloudflare adds some/)).toBeInTheDocument();
        expect(screen.getByText('issue pki.goog')).toBeInTheDocument();
        await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'secret');
        await userEvent.click(screen.getByRole('button', { name: 'Continue anyway' }));
        await waitFor(() =>
          expect(sent[0]).toMatchObject({
            path: '/services/door/certificate/check',
            body: { accept_others: ['issue pki.goog'], current_password: 'secret' }
          })
        );
      });

      it('shows a record that came later, and only that', async () => {
        door = OPEN;
        const others = ['issue pki.goog', 'issue third.example'];
        certificate = { ...ORDERED, until: '2027-03-01T12:00:00Z', in_use: true, others, accepted: ['issue pki.goog'] };
        renderPage();
        expect(await within(await part()).findByText('issue third.example')).toBeInTheDocument();
        expect(screen.queryByText('issue pki.goog')).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'I recognize these' }));
        await waitFor(() => expect(sent[0]).toMatchObject({ body: { accept_others: others } }));
      });

      it('says when the certificate is for a key that the device does not have', async () => {
        door = OPEN;
        certificate = {
          ...ORDERED,
          until: '2027-03-01T12:00:00Z',
          other_key: true,
          next_try_at: '2026-12-26T12:00:00Z'
        };
        const { unmount } = renderPage();
        expect(
          await within(await part()).findByText(/doesn't match the key on nas\..*\d{2}:\d{2}/)
        ).toBeInTheDocument();
        unmount();
        // Until the device asks there is no date to give.
        certificate = { ...certificate, door_asked: false };
        renderPage();
        expect(await within(await part()).findByText(/Waiting for nas to request a certificate/)).toBeInTheDocument();
      });

      it('says when the device is late', async () => {
        door = OPEN;
        certificate = { ...ORDERED, until: '2027-03-01T12:00:00Z', in_use: true, late: true };
        renderPage();
        expect(
          await within(await part()).findByText(/nas should have updated its certificate days ago/)
        ).toBeInTheDocument();
      });

      it('repeats the words of the authority and that it goes on by itself', async () => {
        door = OPEN;
        certificate = { ...ORDERED, problem: 'authority_later', next_try_at: '2099-05-04T12:00:00Z' };
        const { unmount } = renderPage();
        expect(await within(await part()).findByText(/will try again after.*2099/)).toBeInTheDocument();
        unmount();
        certificate = { ...ORDERED, problem: 'authority_refused', detail: 'too many today' };
        renderPage();
        expect(await within(await part()).findByText(/too many today.*will keep trying/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Continue anyway/ })).toBeNull();
      });

      it('says until when it is good, and which records are left when it is stopped', async () => {
        door = OPEN;
        certificate = { ...ORDERED, until: '2027-03-01T12:00:00Z', in_use: true };
        renderPage();
        expect(await within(await part()).findByText(/^Until .*\d/)).toBeInTheDocument();
        expect(screen.queryByText('_acme-challenge.neronet-1.dedyn.io')).toBeNull();
        await userEvent.click(screen.getByRole('button', { name: 'Stop automatic certificates' }));
        const dialog = within(await screen.findByRole('dialog'));
        expect(dialog.getByText(/works until (March 1|1 March|Mar 1|1 Mar)/)).toBeInTheDocument();
        expect(screen.queryByText(/You can now delete these records/)).toBeNull();
        await userEvent.click(dialog.getByRole('button', { name: 'Stop automatic certificates' }));
        expect(await screen.findByText(/You can now delete these records/)).toBeInTheDocument();
        expect(screen.getByText('_acme-challenge.neronet-1.dedyn.io')).toBeInTheDocument();
      });

      it('names no date when it is stopped before there is a certificate', async () => {
        door = OPEN;
        certificate = { ...ORDERED };
        renderPage();
        await part();
        await userEvent.click(screen.getByRole('button', { name: 'Stop automatic certificates' }));
        const dialog = within(await screen.findByRole('dialog'));
        expect(dialog.getByText(/pages that need a certificate can't be opened/)).toBeInTheDocument();
        expect(dialog.queryByText(/works until/)).toBeNull();
      });

      it('looks in the public lists only when asked to, and shows what somebody else got', async () => {
        door = OPEN;
        const good = { ...ORDERED, until: '2027-03-01T12:00:00Z', in_use: true };
        certificate = { ...good, lists: { on: false, seen_at: null, strange: [] } };
        const { unmount } = renderPage();
        const lists = within(await screen.findByTestId('certificate-lists'));
        expect(lists.getByText(/Cert Spotter, an outside service/)).toBeInTheDocument();
        await userEvent.click(lists.getByRole('button', { name: 'Turn on' }));
        expect(sent).toEqual([]);
        await userEvent.type(lists.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'secret');
        await userEvent.click(lists.getByRole('button', { name: 'Turn on' }));
        await waitFor(() =>
          expect(sent[0]).toMatchObject({
            path: '/services/door/certificate/lists',
            body: { watch: true, current_password: 'secret' }
          })
        );
        unmount();

        const key = 'a'.repeat(64);
        certificate = {
          ...good,
          lists: {
            on: true,
            seen_at: '2026-12-24T12:00:00Z',
            strange: [{ key, names: ['photos.casa.example.com'], issuer: 'Other CA', until: '2027-02-01T12:00:00Z' }]
          }
        };
        const { container } = renderPage();
        const found = within(await screen.findByTestId('certificate-lists'));
        expect(found.getByText(/NeroNet didn't request/)).toHaveAttribute('role', 'alert');
        expect(found.getByText('photos.casa.example.com')).toBeInTheDocument();
        await expectNoAxeViolations(container);
        await userEvent.type(found.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'secret');
        await userEvent.click(found.getByRole('button', { name: 'I recognize these' }));
        await waitFor(() => expect(sent.at(-1)).toMatchObject({ body: { known: [key], current_password: 'secret' } }));
      });

      it('is left out while no device has the door, and with a server that knows nothing of it', async () => {
        door = OPEN;
        renderPage();
        await card();
        expect(screen.queryByTestId('certificate')).toBeNull();
      });
    });

    it('opens a new web page of that device over https when asked to', async () => {
      door = OPEN;
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
      await choose(/^Type/, 'Web page');
      await choose(/^Device/, 'homebox');
      expect(screen.queryByRole('checkbox', { name: /Open with HTTPS/ })).toBeNull();
      await choose(/^Device/, 'nas');
      const https = screen.getByRole('checkbox', { name: /Open with HTTPS/ });
      // A program on the device itself may take its visitors for the person sitting there.
      expect(https).not.toBeChecked();
      await userEvent.click(https);
      expect(screen.getByText(/If it asks for no password there/)).toBeInTheDocument();
      await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Photos');
      await userEvent.click(screen.getByRole('button', { name: 'Add' }));
      await waitFor(() => expect(sent[0]?.body).toMatchObject({ kind: 'web', page: true }));
    });

    it('takes a page of a thing at home for one to open over https', async () => {
      door = { ...OPEN, node_id: 'n-home', name: 'homebox' };
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Add service' }));
      await choose(/^Type/, 'Web page');
      await choose(/^Device/, 'homebox');
      expect(screen.getByRole('checkbox', { name: /Open with HTTPS/ })).not.toBeChecked();
      await choose(/^Location/, 'On its local network');
      expect(screen.getByRole('checkbox', { name: /Open with HTTPS/ })).toBeChecked();
    });

    it('leaves a service as it is until somebody asks for https', async () => {
      door = OPEN;
      services = [PHOTOS];
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: 'Edit Photos' }));
      expect(await screen.findByRole('checkbox', { name: /Open with HTTPS/ })).not.toBeChecked();
    });

    it('shows the key of a program before it is accepted, and the old one when it changed', async () => {
      door = OPEN;
      const page = { open: true, state: 'other_key' as const, keys: [], seen_key: KEY };
      services = [{ ...PHOTOS, kind: 'web_secure', host: 'photos.casa.example.com', page }];
      const { container, unmount } = renderPage();
      expect(await screen.findByText('https://photos.casa.example.com')).toBeInTheDocument();
      expect(screen.getByText(/One step left/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: /Check key/ }));
      expect(screen.getByText(KEY)).toBeInTheDocument();
      await expectNoAxeViolations(container);
      await userEvent.type(
        within(screen.getByRole('dialog')).getByLabelText(/password/i, { selector: 'input, textarea, select' }),
        'secret'
      );
      await userEvent.click(screen.getByRole('button', { name: 'Accept key' }));
      await waitFor(() =>
        expect(sent[0]).toEqual({
          method: 'PUT',
          path: '/services/svc-1/page-keys',
          body: { keys: [KEY], current_password: 'secret' }
        })
      );
      unmount();
      services = [{ ...PHOTOS, kind: 'web_secure', page: { ...page, keys: ['cd'.repeat(32)] } }];
      renderPage();
      await userEvent.click(await screen.findByRole('button', { name: /Check key/ }));
      expect(screen.getByText('cd'.repeat(32))).toBeInTheDocument();
      expect(screen.getByText(/don't accept it/)).toBeInTheDocument();
    });

    it('accepts the key that was compared, not one that came meanwhile', async () => {
      door = OPEN;
      const page = { open: true, state: 'other_key' as const, keys: [], seen_key: KEY };
      services = [{ ...PHOTOS, kind: 'web_secure', page }];
      const { client } = renderPage();
      await userEvent.click(await screen.findByRole('button', { name: /Check key/ }));
      services = [{ ...PHOTOS, kind: 'web_secure', page: { ...page, seen_key: 'ef'.repeat(32) } }];
      await client.invalidateQueries();
      expect(await screen.findByText(/key changed while you were checking/)).toHaveAttribute('role', 'alert');
      expect(screen.getByText(KEY)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Accept key' })).toBeDisabled();
    });

    it('says why a page does not open', async () => {
      services = [{ ...PHOTOS, page: { open: true, state: 'door_closed', keys: [], seen_key: null } }];
      const { unmount } = renderPage();
      expect(await screen.findByText(/isn't running on nas/)).toBeInTheDocument();
      unmount();
      services = [{ ...PHOTOS, page: { open: true, state: 'refused', keys: [], seen_key: null } }];
      const refused = renderPage();
      expect(await screen.findByText(new RegExp(`doesn't allow port ${PHOTOS.port} yet`))).toBeInTheDocument();
      refused.unmount();
      services = [{ ...PHOTOS, page: { open: false, state: 'answers', keys: [], seen_key: null } }];
      renderPage();
      expect(await screen.findByText(/Can't open with HTTPS/)).toBeInTheDocument();
    });
  });
});

describe('a later read that fails', () => {
  it('keeps the dialog of a new file server, with what was typed', async () => {
    const served = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).includes('/spaces') ? json({ providers: [] }) : served(url, init)
    );
    const { client } = renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Add file server' }));
    await userEvent.type(screen.getByRole('textbox', { name: /^Name/ }), 'Home');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 }))
    );
    await act(() => client.refetchQueries());

    expect(await screen.findByText("Couldn't load services")).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /^Name/ })).toHaveValue('Home');
  });
});
