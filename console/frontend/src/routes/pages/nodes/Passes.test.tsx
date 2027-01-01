import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../../context/AuthContext';
import { x25519Base } from '../../../devices/x25519';
import { saveTextFile } from '../../../portal/platform';
import { createQueryClient } from '../../../services/queries';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { ShellProvider } from '../../shell';
import NodesRoute from '../NodesRoute';

// The picture is tested where it is drawn; here what stands in it counts.
vi.mock('../../../devices/QrCode', () => ({
  QrCode: ({ value, label }: { value: string; label: string }) => (
    <pre role="img" aria-label={label}>
      {value}
    </pre>
  )
}));

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

const soon = () => new Date(Date.now() + 2 * 3600_000 + 5_000).toISOString();
const PASS = {
  id: 'n-pass',
  name: 'Plumber',
  ends_at: soon(),
  created_at: soon(),
  created_by: { id: 'u-me', name: 'anna' },
  online: false,
  services: [{ id: 's-1', name: 'Photos', kind: 'web' }]
};
const DEVICE = {
  id: 'n-pass',
  name: 'Plumber',
  overlay_ipv4: '100.64.0.9',
  device_kind: 'profile',
  role: 'CLIENT_ORIGIN',
  pass_ends_at: PASS.ends_at
};
const service = { protocol: 'TCP', description: '', access: [], requests: [], device_name: 'nas' };
const SERVICES = [
  { ...service, id: 's-1', name: 'Photos', kind: 'web', port: 2342 },
  { ...service, id: 's-2', name: 'Files', kind: 'files_smb', port: 445 },
  { ...service, id: 's-3', name: 'Whole home', kind: 'network', port: null },
  { ...service, id: 's-4', name: 'Screen', kind: 'desktop', port: 7610 }
];
const MADE = {
  pass: PASS,
  profile: {
    address: '100.64.0.9',
    server_public_key: 'SERVERKEY',
    endpoint: 'vpn.example.org:51820',
    allowed_ips: ['100.64.0.2/32']
  },
  open: [
    { service_id: 's-1', name: 'Photos', kind: 'web', address: '100.64.0.2', port: 2342, protocol: 'TCP' },
    { service_id: 's-2', name: 'Files', kind: 'files_smb', address: '100.64.0.2', port: 445, protocol: 'TCP' }
  ]
};

let seen: string | null;
let can: { can_make: boolean; reason?: string };
let refuse: { status: number; code: string } | null;
let sent: Array<{ method: string; path: string; body?: Record<string, unknown> }>;

beforeEach(() => {
  seen = null;
  can = { can_make: true };
  refuse = null;
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (refuse) return json({ error: 'refused', code: refuse.code }, refuse.status);
        return method === 'POST' ? json(MADE, 201) : method === 'PUT' ? json({ pass: PASS }) : json(null, 204);
      }
      if (path === '/passes') return json({ passes: [{ ...PASS, last_seen_at: seen }], ...can });
      if (path === '/services') return json({ services: SERVICES });
      if (path === '/nodes') return json({ nodes: [DEVICE] });
      if (path === '/nodes/n-pass') return json({ node: DEVICE });
      return json({ error: 'not found' }, 404);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderPage(at = '/nodes', role = 'admin') {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const auth = {
    user: { id: 'u-me', username: 'anna', role: 'user', org_role: role, organization_id: 'org-1' }
  } as unknown as AuthValue;
  return renderUI(
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={client}>
        <ShellProvider>
          <MemoryRouter initialEntries={[at]}>
            <Routes>
              <Route path="/nodes" element={<NodesRoute />} />
              <Route path="/nodes/:id" element={<NodesRoute />} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

const openDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Create temporary access' }));
  return screen.findByRole('dialog');
};

vi.mock('../../../portal/platform', async (original) => ({ ...(await original<object>()), saveTextFile: vi.fn() }));

describe('a pass for a visitor', () => {
  it('is made with keys of this browser, and shows the private one only in the code', async () => {
    renderPage();
    const dialog = await openDialog();
    const make = await within(dialog).findByRole('button', { name: 'Create' });
    expect(make).toBeDisabled();
    expect(within(dialog).queryByRole('checkbox', { name: 'Whole home' })).toBeNull();
    expect(within(dialog).queryByRole('checkbox', { name: 'Screen' })).toBeNull();
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Name/ }), ' Plumber ');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Photos' }));
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Files' }));
    await expectNoAxeViolations(dialog);
    await userEvent.click(make);

    expect(await screen.findByText('This code is shown only once.')).toBeInTheDocument();
    const config = screen.getByRole('img', { name: 'QR code for Plumber' }).textContent!;
    // The same for a computer, which cannot scan it.
    await userEvent.click(screen.getByRole('button', { name: 'Download configuration' }));
    expect(saveTextFile).toHaveBeenCalledWith(config, 'plumber.conf');
    const privateKey = /PrivateKey = (.+)/.exec(config)![1]!;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      path: '/passes',
      body: { name: 'Plumber', service_ids: ['s-1', 's-2'], minutes: 180 }
    });
    expect(JSON.stringify(sent)).not.toContain(privateKey);
    const bytes = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    expect(x25519Base(bytes(privateKey))).toEqual(bytes(sent[0]!.body!.public_key as string));
    expect(config).toContain(`PresharedKey = ${String(sent[0]!.body!.preshared_key)}`);
    expect(config).not.toMatch(/DNS|0\.0\.0\.0/);

    expect(screen.getByRole('img', { name: 'QR code for Photos' })).toHaveTextContent('http://100.64.0.2:2342/');
    expect(screen.getByText('smb://100.64.0.2')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'QR code for Files' })).toBeNull();
    await expectNoAxeViolations(screen.getByRole('dialog'));
    // It cannot be shown again, so a slip does not close it.
    await userEvent.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['no_gateway', /first choose a gateway: the always-on computer they connect/],
    ['signed_list', /waits for the owner's signature/]
  ])('says why none can be made, and what to do: %s', async (reason, words) => {
    can = { can_make: false, reason };
    renderPage();
    const dialog = await openDialog();
    expect(await within(dialog).findByText(words)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it('keeps the form when the server refuses, and says why', async () => {
    refuse = { status: 409, code: 'too_many_passes' };
    renderPage();
    const dialog = await openDialog();
    await userEvent.type(await within(dialog).findByRole('textbox', { name: /^Name/ }), 'Plumber');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Photos' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));
    expect(await within(dialog).findByText(/Revoke a temporary access first/)).toHaveAttribute('role', 'alert');
    expect(within(dialog).getByRole('checkbox', { name: 'Photos' })).toBeChecked();
  });

  it('stands in the list of devices with its end, and is offered to nobody who may not make one', async () => {
    const { unmount } = renderPage();
    expect(await screen.findByText(/expires in 2 hours/)).toBeInTheDocument();
    expect(screen.getByText('Temporary')).toBeInTheDocument();
    unmount();
    renderPage('/nodes', 'network_admin');
    await screen.findByText(/expires in 2 hours/);
    expect(screen.queryByRole('button', { name: 'Create temporary access' })).toBeNull();
  });

  it('is removed, and not taken back, once the visitor came in', async () => {
    seen = '2026-12-27T10:00:00Z';
    renderPage('/nodes/n-pass');
    await userEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('dialog', { name: 'Remove Plumber?' })).toHaveTextContent(
      'The phone disconnects immediately'
    );
  });

  it('can only get another end, or be taken back', async () => {
    renderPage('/nodes/n-pass');
    expect(await screen.findByText('Photos')).toBeInTheDocument();
    for (const name of [/^Block/, /^Remove/, /^Test connection/, /^Save/])
      expect(screen.queryByRole('button', { name })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Change expiration' }));
    await userEvent.click(screen.getByRole('combobox', { name: /^Duration/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Another date' }));
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Day and time/), { target: { value: '2020-01-01T10:00' } });
    expect(await screen.findByText(/between 15 minutes and 30 days/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('combobox', { name: /^Duration/ }));
    await userEvent.click(await screen.findByRole('option', { name: '1 week' }));
    await userEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent[0]).toEqual({ method: 'PUT', path: '/passes/n-pass/end', body: { minutes: 7 * 24 * 60 } });

    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    const confirm = await screen.findByRole('dialog', { name: "Revoke Plumber's access?" });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(sent[1]).toMatchObject({ method: 'DELETE', path: '/passes/n-pass' }));
    expect(await screen.findByRole('button', { name: 'Create temporary access' })).toBeInTheDocument();
  });
});
