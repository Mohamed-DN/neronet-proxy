import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import type { DecoysData, DecoyTouch } from '../../services/queries/decoys';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import DecoysRoute from './DecoysRoute';

const touch = (extra: Partial<DecoyTouch>): DecoyTouch => ({
  id: 't-1',
  kind: 'files',
  port: 445,
  device_name: 'nas',
  source_node_id: 'n-laptop',
  source_name: 'laptop',
  source_address: '100.64.0.7',
  last_address: null,
  source_blocked: false,
  person: 'anna',
  opened: 3,
  spoke: 1,
  first_at: new Date(Date.now() - 60_000).toISOString(),
  last_at: new Date().toISOString(),
  reviewed_at: null,
  ...extra
});

let data: DecoysData;
let refuse: { status: number; body: unknown } | null;
let sent: Array<{ method: string; path: string; body: unknown }>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  data = {
    decoys: [
      {
        id: 'd-1',
        node_id: 'n-nas',
        device_name: 'nas',
        address: '100.64.0.2',
        kind: 'files',
        port: 445,
        state: 'active'
      },
      { id: 'd-2', node_id: 'n-nas', device_name: 'nas', address: '100.64.0.2', kind: 'ssh', port: 22, state: 'in_use' }
    ],
    touches: [],
    devices: [
      { id: 'n-nas', name: 'nas', can_hold: true },
      { id: 'n-phone', name: 'phone', can_hold: false }
    ],
    expected: []
  };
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
      return path === '/decoys' ? json(data) : json({ error: 'not found' }, 404);
    })
  );
});

afterEach(() => vi.unstubAllGlobals());

function renderPage(orgRole = 'admin') {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const auth = { user: { id: 'u-me', username: 'me', role: 'user', org_role: orgRole } } as unknown as AuthValue;
  return renderUI(
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <DecoysRoute />
        </MemoryRouter>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

async function choose(field: RegExp, option: string) {
  await userEvent.click(screen.getByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

describe('DecoysRoute', () => {
  it('places the first decoy on a device that can hold one', async () => {
    data.decoys = [];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Place a decoy' }));
    await userEvent.click(screen.getByRole('combobox', { name: /On which device/ }));
    expect(screen.queryByRole('option', { name: 'phone' })).toBeNull();
    await userEvent.click(await screen.findByRole('option', { name: 'nas' }));
    await choose(/look like/, 'Shared folder');
    await expectNoAxeViolations(document.body);
    await userEvent.click(screen.getByRole('button', { name: 'Place' }));
    await waitFor(() =>
      expect(sent).toEqual([{ method: 'POST', path: '/decoys', body: { node_id: 'n-nas', kind: 'files' } }])
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks for the port of something else, and says why the server refused', async () => {
    renderPage();
    refuse = { status: 409, body: { error: 'x', code: 'port_has_service' } };
    await userEvent.click(await screen.findByRole('button', { name: 'Place a decoy' }));
    await choose(/On which device/, 'nas');
    await choose(/look like/, 'Something else');
    expect(screen.getByRole('button', { name: 'Place' })).toBeDisabled();
    await userEvent.type(screen.getByRole('spinbutton', { name: /Port/ }), '9100');
    await userEvent.click(screen.getByRole('button', { name: 'Place' }));
    expect(await within(screen.getByRole('dialog')).findByText(/has a service/)).toBeInTheDocument();
    expect(sent[0]?.body).toEqual({ node_id: 'n-nas', kind: 'other', port: 9100 });
  });

  it('says that no device can hold one instead of offering a form that cannot work', async () => {
    data = { ...data, decoys: [], devices: data.devices.slice(1) };
    renderPage();
    expect(await screen.findByText(/None of your devices can hold one yet/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Place a decoy' })).toBeNull();
  });

  it('leads to the devices when none can hold a decoy', async () => {
    data = { ...data, decoys: [], devices: data.devices.slice(1) };
    renderPage();
    expect(await screen.findByRole('link', { name: 'Go to Devices' })).toHaveAttribute('href', '/nodes');
  });

  it('tells a device that tried to use a decoy from one that looked, and blocks it on request', async () => {
    data.touches = [
      touch({}),
      touch({
        id: 't-2',
        spoke: 0,
        source_node_id: null,
        source_name: null,
        source_address: '',
        last_address: '100.64.0.99',
        person: null
      }),
      touch({ id: 't-3', reviewed_at: new Date().toISOString(), device_name: 'old-server' })
    ];
    const { container } = renderPage();
    const attempts = within(await screen.findByTestId('decoy-attempts'));
    expect(attempts.getByText('laptop tried to use the fake shared folder on nas')).toBeInTheDocument();
    expect(attempts.getByText('An unknown address looked at the fake shared folder on nas')).toBeInTheDocument();
    expect(attempts.getByText('last address 100.64.0.99')).toBeInTheDocument();
    expect(attempts.getByText('device of anna')).toBeInTheDocument();
    expect(attempts.queryByText(/old-server/)).toBeNull();
    // An address that is no device can be neither blocked nor expected.
    expect(attempts.getAllByRole('button', { name: /^Block/ })).toHaveLength(1);
    expect(attempts.getAllByRole('button', { name: /^Ignore/ })).toHaveLength(1);
    expect(screen.getByText(/a real program uses this port/)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await userEvent.click(attempts.getByRole('button', { name: 'Block laptop' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(sent).toEqual([]);
    await userEvent.click(dialog.getByRole('button', { name: 'Block the device' }));
    await waitFor(() =>
      expect(sent).toEqual([
        {
          method: 'POST',
          path: '/nodes/n-laptop/action',
          body: { action: 'quarantine', params: { reason: 'Tried to use a decoy on nas' } }
        }
      ])
    );
  });

  it('puts an attempt aside, or expects them from a device, until told otherwise', async () => {
    data.touches = [touch({})];
    data.expected = [{ id: 'n-scan', name: 'scanner' }];
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Looked at: laptop/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Ignore laptop from now on' }));
    await userEvent.click(screen.getByRole('button', { name: 'Watch scanner again' }));
    await waitFor(() =>
      expect(sent).toEqual([
        { method: 'POST', path: '/decoys/touches/t-1/review', body: { expected: false } },
        { method: 'POST', path: '/decoys/touches/t-1/review', body: { expected: true } },
        { method: 'DELETE', path: '/decoys/expected/n-scan', body: undefined }
      ])
    );
  });

  it('shows an auditor everything and offers nothing', async () => {
    data.touches = [touch({})];
    renderPage('auditor');
    await screen.findByTestId('decoy-attempts');
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});
