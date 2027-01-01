import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries/client';
import type { OpenRequest, PersonBefore } from '../../../services/queries/openRequests';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import GrantDialog from './GrantDialog';

const MARCO = { id: 'usr-marco', username: 'marco' };
const now = () => new Date().toISOString();
const gateway = (part: object = {}) => ({
  id: 'n-gw',
  name: 'home-server',
  overlay_ipv4: '100.64.0.1',
  is_healthy: true,
  last_heartbeat: now(),
  lan_networks: ['192.168.7.60/32'],
  ...part
});
const service = (part: object = {}) => ({
  id: 'svc-photos',
  node_id: 'n-gw',
  name: 'Photos',
  kind: 'web',
  port: 2342,
  access: [],
  requests: [],
  ...part
});

describe('GrantDialog', () => {
  let services: unknown[];
  let nodes: unknown[];
  let before: PersonBefore;
  let open: boolean;
  let refusal: { status: number; body: unknown } | null;
  let sent: Array<[string, unknown]>;

  beforeEach(() => {
    services = [service()];
    nodes = [gateway()];
    before = {
      person: { id: 'usr-marco', name: 'marco', role: 'member' },
      devices: [{ id: 'n-pc', name: 'pc', connected: true }],
      nobodys: [],
      groups: []
    };
    open = false;
    refusal = null;
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (init?.method && init.method !== 'GET') {
          sent.push([`${init.method} ${url.replace(/^.*\/api/, '')}`, JSON.parse(String(init.body ?? 'null'))]);
          return refusal ? json(refusal.body, refusal.status) : json({ service: { id: 'svc-new' } }, 201);
        }
        if (url.endsWith('/services')) return json({ services });
        if (url.includes('/services/people/')) return json(before);
        if (url.includes('/acl/rules')) return json({ rules: [], epoch: 1, policy_is_open: open, count: 0 });
        if (url.includes('/nodes')) return json({ nodes });
        return json({});
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = async (request?: OpenRequest) => {
    const view = renderUI(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <GrantDialog person={MARCO} request={request} onClose={() => {}} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    await screen.findByLabelText(/^Duration/);
    return view;
  };
  const pick = async (label: RegExp, option: string) => {
    await userEvent.click(screen.getByRole('combobox', { name: label }));
    await userEvent.click(await screen.findByRole('option', { name: option }));
  };
  const grant = () => screen.getByRole('button', { name: 'Grant access' });

  it('gives one person one service for a time', async () => {
    const { baseElement } = await show();
    expect(grant()).toBeDisabled();
    await pick(/^Service/, 'Photos');
    await pick(/^Duration/, '1 day');
    await expectNoAxeViolations(baseElement);
    await userEvent.click(grant());
    expect(await screen.findByRole('heading', { name: 'Access granted' })).toBeInTheDocument();
    expect(sent).toEqual([
      ['POST /services/svc-photos/access', { access: [{ subject: 'user', id: 'usr-marco', minutes: 1440 }] }]
    ]);
    expect(screen.getByRole('link', { name: 'Check access' })).toHaveAttribute(
      'href',
      '/topology?person=usr-marco&service=svc-photos'
    );
  });

  it('opens an address of the home through the device that may, and answers the request', async () => {
    services = [];
    await show({
      id: 'orq-1',
      user_id: 'usr-marco',
      username: 'marco',
      wanted: 'Proxmox',
      reason: '',
      created_at: now()
    });
    await userEvent.type(screen.getByLabelText(/^Address/), 'https://192.168.7.60:8006');
    expect(screen.getByLabelText(/^Name/)).toHaveValue('Proxmox');
    await userEvent.click(grant());
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual([
      'POST /services',
      expect.objectContaining({
        node_id: 'n-gw',
        name: 'Proxmox',
        kind: 'web_secure',
        lan_host: '192.168.7.60',
        lan_port: 8006,
        requestable: false,
        access: [{ subject: 'user', id: 'usr-marco', minutes: 10080, answers: 'orq-1' }]
      })
    ]);
  });

  it('says which address no device may open and where that is allowed, and does not try', async () => {
    services = [];
    nodes = [gateway({ lan_networks: ['192.168.7.77/32'] })];
    await show();
    await userEvent.type(screen.getByLabelText(/^Address/), '192.168.7.60:8006');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Proxmox');
    expect(screen.getByText('No device can open 192.168.7.60')).toBeInTheDocument();
    expect(screen.getByText('192.168.7.60/32')).toBeInTheDocument();
    expect(screen.getByText('home-server can open: 192.168.7.77/32')).toBeInTheDocument();
    expect(grant()).toBeDisabled();
  });

  it('leads to the service that an address already has', async () => {
    services = [service({ name: 'Proxmox', lan_host: '192.168.7.60', lan_port: 8006 })];
    await show();
    await pick(/^Service/, 'New local address…');
    await userEvent.type(screen.getByLabelText(/^Address/), 'https://192.168.7.60:8006');
    expect(grant()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Use Proxmox' }));
    await userEvent.click(grant());
    await waitFor(() => expect(sent[0]?.[0]).toBe('POST /services/svc-photos/access'));
  });

  it('warns of a port with many sites and of a computer that is off', async () => {
    services = [];
    nodes = [gateway({ last_heartbeat: '2020-01-01T00:00:00Z' })];
    await show();
    await userEvent.type(screen.getByLabelText(/^Address/), 'https://192.168.7.60');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Pages');
    expect(screen.getByText(/can host several sites/)).toBeInTheDocument();
    expect(screen.getByText(/won't open until home-server is connected/)).toBeInTheDocument();
  });

  it('assigns a device that counts as nobody’s, on the same page', async () => {
    nodes = [gateway(), { id: 'n-pc', name: 'pc', last_heartbeat: now(), key_fingerprint: '0f1e-2d3c' }];
    before = { ...before, devices: [], nobodys: [{ id: 'n-pc', name: 'pc' }] };
    await show();
    expect(screen.getByText("marco's devices aren't assigned to them")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Assign pc to marco' }));
    // Who added it is no proof whose it is: first what tells the device apart.
    const question = within(await screen.findByRole('dialog', { name: 'Assign pc to marco?' }));
    expect(question.getByText('0f1e-2d3c')).toBeInTheDocument();
    expect(sent).toEqual([]);
    await userEvent.click(question.getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(sent).toEqual([['PUT /nodes/n-pc/person', { user_id: 'usr-marco' }]]));
  });

  it.each([
    ['no device', () => (before = { ...before, devices: [] }), /has no devices yet/],
    [
      'a device that waits',
      () => (before = { ...before, devices: [{ id: 'n-pc', name: 'pc', connected: false, held: 'waiting' as const }] }),
      /pc is waiting for approval/
    ],
    ['an open network', () => (open = true), /^This network is open\. marco can also reach/],
    [
      'an administrator',
      () => (before = { ...before, person: { ...before.person, role: 'admin' } }),
      /marco has the role Administrator/
    ]
  ])('says so for %s', async (_, arrange, text) => {
    arrange();
    await show();
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('says nothing when all is well', async () => {
    await show();
    expect(screen.queryByText(/^This network is open|has no devices|has the role|waiting for approval/)).toBeNull();
  });

  it('says after giving which rule still keeps it shut', async () => {
    await show();
    await pick(/^Service/, 'Photos');
    const access = { id: 'g-1', subject: 'user', user_id: 'usr-marco', expires_at: null, devices: 1, devices_open: 0 };
    services = [service({ access: [{ ...access, kept_out_by_rule: { id: 'r', description: 'NAS only' } }] })];
    await userEvent.click(grant());
    expect(await screen.findByText(/^marco can't open Photos yet\. .*NAS only/)).toBeInTheDocument();
  });

  it('shows what they have and takes it back', async () => {
    services = [
      service({
        access: [
          { id: 'g-1', subject: 'user', user_id: 'usr-marco', expires_at: null },
          { id: 'g-2', subject: 'user', user_id: 'usr-sara', expires_at: null }
        ]
      }),
      service({
        id: 'svc-nas',
        name: 'NAS',
        access: [
          { id: 'g-4', subject: 'group', group_id: 'agr-1', group_name: 'Family', expires_at: null },
          { id: 'g-5', subject: 'group', group_id: 'agr-2', group_name: 'Work', expires_at: null }
        ]
      }),
      service({ id: 'svc-tv', name: 'TV', access: [{ id: 'g-3', subject: 'everyone', expires_at: null }] })
    ];
    before = { ...before, groups: ['agr-1'] };
    await show();
    const has = within(screen.getByRole('region', { name: 'Current access' }));
    expect(has.getAllByRole('listitem')).toHaveLength(3);
    expect(has.getByText(/Group Family/)).toBeInTheDocument();
    expect(has.getAllByRole('button')).toHaveLength(1);
    await userEvent.click(has.getByRole('button', { name: 'Revoke access to Photos for marco' }));
    await waitFor(() => expect(sent).toEqual([['DELETE /services/svc-photos/access/g-1', null]]));
  });

  it('says what the computer may open when the server refuses', async () => {
    services = [];
    refusal = {
      status: 400,
      body: { error: 'no', code: 'outside_home_network', networks: ['192.168.7.77/32', '10.0.0.0/24'] }
    };
    await show();
    await userEvent.type(screen.getByLabelText(/^Address/), '192.168.7.60:8006');
    await userEvent.type(screen.getByLabelText(/^Name/), 'Proxmox');
    await userEvent.click(grant());
    expect(await screen.findByText(/can open only 192.168.7.77\/32, 10.0.0.0\/24/)).toBeInTheDocument();
  });
});
