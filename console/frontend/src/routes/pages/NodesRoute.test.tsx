import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearSession, storeSession } from '../../services/authToken';
import { createQueryClient } from '../../services/queries';
import { setLanguage } from '../../i18n';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import type { ThemeName } from '../../ui/tokens';
import { ShellProvider } from '../shell';
import AuthContext, { type AuthValue } from '../../context/AuthContext';
import NodesRoute from './NodesRoute';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

const mockNodes = [
  {
    id: 'svrn-node-rome',
    name: 'Rome Gateway Alpha',
    hostname: 'gw-rome-01',
    overlay_ipv4: '10.200.0.1',
    overlay_ipv6: 'fd00:beef::1',
    role: 'EXIT_BRIDGE',
    device_kind: 'mesh',
    country_code: 'IT',
    is_healthy: true,
    is_quarantined: false,
    posture_status: 'verified_compliant',
    posture_checks: {
      disk_encrypted: true,
      firewall_active: true,
      os_name: 'Linux',
      os_version: '6.6.0',
      is_rootless: true,
      measured_at: '2026-09-24T07:00:00Z'
    },
    risk_score: 15,
    public_key: 'WGPubKeyRome11111111111111111111111111111111=',
    last_heartbeat: new Date().toISOString()
  },
  {
    id: 'svrn-node-berlin',
    name: 'Berlin Relay Bravo',
    hostname: 'relay-berlin-01',
    overlay_ipv4: '10.200.0.2',
    overlay_ipv6: 'fd00:beef::2',
    role: 'RELAY',
    device_kind: 'mesh',
    country_code: 'DE',
    is_healthy: true,
    is_quarantined: false,
    posture_status: 'unverified',
    posture_checks: {
      disk_encrypted: null,
      firewall_active: null,
      os_name: 'Linux',
      os_version: '6.6.0',
      is_rootless: null,
      measured_at: null
    },
    risk_score: null,
    public_key: 'WGPubKeyBerlin2222222222222222222222222222222=',
    last_heartbeat: new Date().toISOString()
  },
  {
    id: 'svrn-node-paris',
    name: 'Paris Client Charlie',
    hostname: 'client-paris-01',
    overlay_ipv4: '10.200.0.3',
    overlay_ipv6: 'fd00:beef::3',
    role: 'CLIENT_ORIGIN',
    device_kind: 'profile',
    country_code: 'FR',
    is_healthy: false,
    is_quarantined: true,
    quarantine_reason: 'Detected anomalous egress burst',
    posture_status: 'non_compliant',
    posture_checks: {
      disk_encrypted: false,
      firewall_active: false,
      os_name: 'Linux',
      os_version: '6.1.0',
      is_rootless: false
    },
    risk_score: 85,
    public_key: 'WGPubKeyParis33333333333333333333333333333333=',
    last_heartbeat: new Date(Date.now() - 3600_000).toISOString()
  }
];

function renderNodes(initialEntries = ['/nodes'], theme: ThemeName = 'light', auth: AuthValue | null = null) {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { retry: false, refetchOnWindowFocus: false }
  });

  const result = renderUI(
    <QueryClientProvider client={queryClient}>
      <AuthContext.Provider value={auth}>
        <ShellProvider>
          <MemoryRouter initialEntries={initialEntries}>
            <Routes>
              <Route path="/nodes" element={<NodesRoute />} />
              <Route path="/nodes/:id" element={<NodesRoute />} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </AuthContext.Provider>
    </QueryClientProvider>,
    { theme }
  );

  return { queryClient, ...result };
}

/** The same page for somebody who may change a device. */
function renderNodesAsAdmin(initialEntries: string[]) {
  const user = { id: 'u1', username: 'admin', role: 'admin', org_role: 'admin' };
  const auth = { user, role: 'admin', isAuthenticated: true, loading: false } as unknown as AuthValue;
  return renderNodes(initialEntries, 'light', auth);
}

/** The fleet list only, so names in the open device page do not match twice. */
function listTable(): HTMLElement {
  return screen.getByRole('table');
}

function fleetFetch(nodes: unknown[]) {
  return vi.fn(async (url: string) => (url === '/api/nodes' ? jsonResponse({ nodes }) : jsonResponse({})));
}

describe('Devices page', () => {
  beforeEach(() => {
    localStorage.clear();
    storeSession({ token: 'test-token' });
    vi.stubGlobal(
      'WebSocket',
      class {
        close() {}
        send() {}
        addEventListener() {}
        removeEventListener() {}
      }
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    clearSession();
    await setLanguage('en');
    localStorage.clear();
  });

  it('lists devices in plain words, with checks not confirmed and an em dash for an unscored risk', async () => {
    vi.stubGlobal('fetch', fleetFetch(mockNodes));

    renderNodes();

    expect(screen.getByRole('heading', { name: 'Devices', level: 1 })).toBeInTheDocument();
    await within(await screen.findByRole('table')).findByText('Rome Gateway Alpha');
    expect(screen.getByText('Checks passed, as reported by the device')).toBeInTheDocument();
    expect(screen.getByText('Not received')).toBeInTheDocument();
    expect(screen.getByText('Checks failed')).toBeInTheDocument();
    const berlin = within(listTable()).getByText('Berlin Relay Bravo').closest('tr') as HTMLElement;
    // The risk and the response-time cells both read em dash for a device that has none.
    expect(within(berlin).getAllByText('—').length).toBeGreaterThanOrEqual(1);
  });

  it('reads Unknown type when a device has no role', async () => {
    const noRole = { ...mockNodes[0], id: 'svrn-node-norole', name: 'No Role Delta', role: undefined };
    vi.stubGlobal('fetch', fleetFetch([noRole]));

    renderNodes();

    await waitFor(() => {
      expect(within(listTable()).getByText('No Role Delta')).toBeInTheDocument();
    });
    expect(within(listTable()).getByText('Unknown type')).toBeInTheDocument();
  });

  it('names the profile gateway and WireGuard-app devices by what they are', async () => {
    const gateway = {
      ...mockNodes[1],
      id: 'svrn-node-gw',
      name: 'Office Gateway',
      role: 'CLIENT_ORIGIN',
      is_profile_gateway: true,
      profile_gateway_endpoint: '203.0.113.9:51820'
    };
    const phone = {
      ...mockNodes[1],
      id: 'svrn-node-phone',
      name: 'Owner iPhone',
      role: 'CLIENT_ORIGIN',
      device_kind: 'profile',
      last_heartbeat: null,
      last_handshake_at: new Date(Date.now() - 20_000).toISOString()
    };
    vi.stubGlobal('fetch', fleetFetch([gateway, phone]));

    renderNodes();

    const gwRow = (await within(await screen.findByRole('table')).findByText('Office Gateway')).closest(
      'tr'
    ) as HTMLElement;
    const phoneRow = within(listTable()).getByText('Owner iPhone').closest('tr') as HTMLElement;
    expect(within(gwRow).getByText('Gateway')).toBeInTheDocument();
    expect(within(phoneRow).getByText('With the WireGuard app')).toBeInTheDocument();
    expect(within(listTable()).queryByText('User device')).toBeNull();
  });

  it('judges a WireGuard-app device by the handshake its gateway reported', async () => {
    const base = { ...mockNodes[1], role: 'CLIENT_ORIGIN', device_kind: 'profile', last_heartbeat: null };
    const fresh = {
      ...base,
      id: 'p-fresh',
      name: 'Fresh Phone',
      last_handshake_at: new Date(Date.now() - 30_000).toISOString()
    };
    const stale = {
      ...base,
      id: 'p-stale',
      name: 'Stale Phone',
      last_handshake_at: new Date(Date.now() - 10 * 60_000).toISOString()
    };
    const never = { ...base, id: 'p-never', name: 'Never Phone', last_handshake_at: null };
    vi.stubGlobal('fetch', fleetFetch([fresh, stale, never]));

    renderNodes();

    const row = async (name: string) =>
      (await within(await screen.findByRole('table')).findByText(name)).closest('tr') as HTMLElement;
    expect(within(await row('Fresh Phone')).getByText('Connected')).toBeInTheDocument();
    expect(within(await row('Stale Phone')).getByText('Last connected 10 minutes ago')).toBeInTheDocument();
    expect(within(await row('Never Phone')).getAllByText('Not measured').length).toBeGreaterThanOrEqual(1);
    expect(within(listTable()).queryByText('Not connected')).toBeNull();
  });

  it('labels the gateway and profile devices in Italian', async () => {
    const gateway = { ...mockNodes[1], id: 'gw-it', name: 'Gateway Ufficio', is_profile_gateway: true };
    const phone = { ...mockNodes[1], id: 'ph-it', name: 'iPhone', device_kind: 'profile', last_handshake_at: null };
    vi.stubGlobal('fetch', fleetFetch([gateway, phone]));

    await setLanguage('it');
    renderNodes();

    const phoneRow = (await within(await screen.findByRole('table')).findByText('iPhone')).closest('tr') as HTMLElement;
    expect(within(phoneRow).getByText('Con l’app WireGuard')).toBeInTheDocument();
    // Reachability and the new response-time column both say not measured for a device never pinged.
    expect(within(phoneRow).getAllByText('Non misurato').length).toBeGreaterThanOrEqual(1);
    const gwRow = within(listTable()).getByText('Gateway Ufficio').closest('tr') as HTMLElement;
    expect(within(gwRow).getByText('Gateway')).toBeInTheDocument();
  });

  it('shows which gateway a WireGuard-app device connects through in its details', async () => {
    const phone = {
      ...mockNodes[1],
      id: 'svrn-node-phone',
      name: 'Owner iPhone',
      device_kind: 'profile',
      gateway_node_id: 'svrn-node-gw'
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/nodes') return jsonResponse({ nodes: [phone] });
        if (url.endsWith('/api/nodes/svrn-node-phone')) return jsonResponse({ node: phone });
        if (url === '/api/devices/gateways') {
          return jsonResponse({
            gateways: [
              {
                node_id: 'svrn-node-gw',
                name: 'Office Gateway',
                endpoint: '203.0.113.9:51820',
                public_key: 'k',
                is_default: true,
                devices: 1,
                online: true,
                last_seen_at: null
              }
            ]
          });
        }
        return jsonResponse({});
      })
    );

    renderNodes(['/nodes/svrn-node-phone']);

    const page = await screen.findByTestId('device-page');
    expect(await within(page).findByText('Connects through Office Gateway at 203.0.113.9:51820')).toBeInTheDocument();
  });

  it('will not revoke the profile gateway, and says what to do instead', async () => {
    const gateway = { ...mockNodes[0], is_profile_gateway: true, profile_gateway_endpoint: '203.0.113.9:51820' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/nodes') return jsonResponse({ nodes: [gateway] });
        if (url.endsWith('/api/nodes/svrn-node-rome')) return jsonResponse({ node: gateway });
        return jsonResponse({});
      })
    );

    renderNodes(['/nodes/svrn-node-rome']);

    const page = await screen.findByTestId('device-page');
    const revoke = await within(page).findByRole('button', { name: 'Remove' });
    expect(revoke).toBeDisabled();
    expect(
      within(page).getByText(
        'Removing it would cut off the phones and computers that connect through it. Move them to another gateway first, then remove this one from the gateways in “Settings”.'
      )
    ).toBeInTheDocument();
  });

  it('sets each row in signage rhythm: a station symbol first, the status in words, and a risk number with a word band', async () => {
    vi.stubGlobal('fetch', fleetFetch(mockNodes));
    renderNodes();

    const table = await screen.findByRole('table');
    const row = within(table).getByText('Rome Gateway Alpha').closest('tr') as HTMLElement;
    const firstCell = row.querySelector('td') as HTMLElement;
    expect(firstCell.firstElementChild?.firstElementChild).toHaveAttribute('data-station', 'service');
    expect(within(row).getByText('Connected')).toBeInTheDocument();
    expect(row).toHaveClass('h-[52px]');
    // 15 is a plain number, with its band beside it and no coloured box around either.
    const risk = within(row).getByText('15');
    expect(risk.parentElement).toHaveTextContent('15low');
    expect(`${risk.className} ${risk.parentElement?.className}`).not.toMatch(/\b(bg-|border)/);
    // The blocked device is a different symbol, not a different colour.
    const blocked = within(table).getByText('Paris Client Charlie').closest('tr') as HTMLElement;
    expect(blocked.querySelector('svg[data-station]')).toHaveAttribute('data-station', 'blocked');
    expect(within(blocked).getByText('Blocked')).toBeInTheDocument();
  });

  it('puts what is connected first and what waits last, and opens a device from anywhere on its row', async () => {
    const [alpha, bravo, charlie] = mockNodes;
    const held = { is_quarantined: true, quarantine_reason: 'admission:pending_approval' };
    vi.stubGlobal(
      'fetch',
      fleetFetch([{ ...bravo!, ...held, admission_hold: 'pending_approval' }, charlie!, alpha!] as typeof mockNodes)
    );
    renderNodes();
    const table = await screen.findByRole('table');
    const names = within(table)
      .getAllByRole('link')
      .map((link) => link.textContent);
    expect(names).toEqual(['Rome Gateway Alpha', 'Paris Client Charlie', 'Berlin Relay Bravo']);
    // The copy button of the address is not a way in.
    await userEvent.click(within(table).getAllByRole('button', { name: /copy/i })[0]!);
    const opened = () => vi.mocked(fetch).mock.calls.some(([url]) => String(url).endsWith(`/api/nodes/${alpha!.id}`));
    expect(opened()).toBe(false);
    await userEvent.click(within(table).getByText('Connected'));
    await waitFor(() => expect(opened()).toBe(true));
  });

  it('filters by search and by block status', async () => {
    vi.stubGlobal('fetch', fleetFetch(mockNodes));

    const user = userEvent.setup();
    renderNodes();

    await waitFor(() => {
      expect(within(listTable()).getByText('Rome Gateway Alpha')).toBeInTheDocument();
    });

    await user.type(screen.getByRole('textbox'), 'Berlin');
    expect(within(listTable()).getByText('Berlin Relay Bravo')).toBeInTheDocument();
    expect(within(listTable()).queryByText('Rome Gateway Alpha')).not.toBeInTheDocument();

    await user.clear(screen.getByRole('textbox'));
    await user.click(screen.getByRole('radio', { name: /^Blocked/ }));
    expect(within(listTable()).getByText('Paris Client Charlie')).toBeInTheDocument();
    expect(within(listTable()).queryByText('Berlin Relay Bravo')).not.toBeInTheDocument();
  });

  it('filters with no match show FilteredEmptyState with Clear filters', async () => {
    vi.stubGlobal('fetch', fleetFetch(mockNodes));

    const user = userEvent.setup();
    renderNodes();

    await waitFor(() => {
      expect(within(listTable()).getByText('Rome Gateway Alpha')).toBeInTheDocument();
    });

    await user.type(screen.getByRole('textbox'), 'no such device');
    expect(screen.getByText('No results')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(within(listTable()).getByText('Rome Gateway Alpha')).toBeInTheDocument();
  });

  it('block asks for a reason, then sends the request', async () => {
    let blocked = false;
    const fetchSpy = vi.fn(async (url: string) => {
      if (url === '/api/nodes') return jsonResponse({ nodes: [{ ...mockNodes[0], is_quarantined: blocked }] });
      if (url.endsWith('/api/nodes/svrn-node-rome/quarantine')) {
        blocked = true;
        return jsonResponse({ success: true });
      }
      if (url.endsWith('/api/nodes/svrn-node-rome')) {
        return jsonResponse({ node: { ...mockNodes[0], is_quarantined: blocked } });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchSpy);

    const user = userEvent.setup();
    renderNodes(['/nodes/svrn-node-rome']);

    const page = await screen.findByTestId('device-page');
    await user.click(await within(page).findByRole('button', { name: 'Block' }));

    const confirm = await screen.findByRole('dialog', { name: 'Block this device?' });
    await user.type(within(confirm).getByLabelText('Reason (optional)'), 'Testing security response');
    await user.click(within(confirm).getByRole('button', { name: 'Block' }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/nodes/svrn-node-rome/quarantine'),
        expect.objectContaining({ method: 'POST', body: expect.stringContaining('Testing security response') })
      );
    });
  });

  it('revoke sends the localised default reason', async () => {
    const fetchSpy = vi.fn(async (url: string) => {
      if (url === '/api/nodes') return jsonResponse({ nodes: [mockNodes[0]] });
      if (url.endsWith('/api/nodes/svrn-node-rome/revoke')) return jsonResponse({ success: true });
      if (url.endsWith('/api/nodes/svrn-node-rome')) return jsonResponse({ node: mockNodes[0] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchSpy);

    const user = userEvent.setup();
    renderNodes(['/nodes/svrn-node-rome']);

    const page = await screen.findByTestId('device-page');
    await user.click(await within(page).findByRole('button', { name: 'Remove' }));

    const confirm = await screen.findByRole('dialog', { name: 'Remove Rome Gateway Alpha from the network?' });
    await user.type(within(confirm).getByRole('textbox'), 'Rome Gateway Alpha');
    await user.click(within(confirm).getByRole('button', { name: 'Remove' }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/nodes/svrn-node-rome/revoke'),
        expect.objectContaining({ body: expect.stringContaining('Removed by an administrator') })
      );
    });
  });

  it('shows no English device values in Italian', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/nodes') return jsonResponse({ nodes: [mockNodes[0]] });
        if (url.endsWith('/api/nodes/svrn-node-rome')) return jsonResponse({ node: mockNodes[0] });
        return jsonResponse({});
      })
    );

    await setLanguage('it');
    renderNodes(['/nodes/svrn-node-rome']);

    const page = await screen.findByTestId('device-page');
    await waitFor(() => expect(page.textContent).toContain('Sì'));
    const text = page.textContent ?? '';
    for (const english of ['Encrypted', 'Plaintext', 'Active', 'Inactive', 'Yes', 'Rootless']) {
      expect(text).not.toContain(english);
    }
    expect(text).toContain('Connesso');
  });

  it('writes dashes, not zeros, on the filters when the list cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({}, 500))
    );
    renderNodes(['/nodes']);

    await screen.findByRole('button', { name: /try again|retry/i });
    const filters = screen.getByRole('radiogroup', { name: 'Filter devices' });
    expect(filters).not.toHaveTextContent('0');
    expect(filters).toHaveTextContent('—');
  });

  it('does not head the page of a device that cannot be read with its bare id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/nodes' ? jsonResponse({ nodes: [] }) : jsonResponse({ code: 'not_found' }, 404)
      )
    );
    renderNodes(['/nodes/svrn-node-gone']);

    await screen.findByText("Couldn't load the device");
    expect(screen.queryByText('svrn-node-gone')).toBeNull();
  });

  it('empty fleet offers Add device', async () => {
    vi.stubGlobal('fetch', fleetFetch([]));

    const { container } = renderNodes(['/nodes']);

    await waitFor(() => {
      expect(screen.getByText('No devices found')).toBeInTheDocument();
    });
    expect(screen.getAllByRole('button', { name: 'Add device' }).length).toBeGreaterThan(0);
    await expectNoAxeViolations(container, 'light');
  });

  it.each(['light', 'dark'] as const)('has no axe violations with the list in %s theme', async (theme) => {
    vi.stubGlobal('fetch', fleetFetch(mockNodes));

    const { container, unmount } = renderNodes(['/nodes'], theme);
    await waitFor(() => {
      expect(within(listTable()).getByText('Rome Gateway Alpha')).toBeInTheDocument();
    });
    await expectNoAxeViolations(container, theme);
    unmount();
  });

  it('says why a device is not connected and what to try, and gives it another name', async () => {
    const device = {
      ...mockNodes[1],
      last_heartbeat: new Date(Date.now() - 3600_000).toISOString(),
      dns_name: 'berlin.example.com'
    };
    const sent: Array<[string, unknown]> = [];
    let refuse = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === 'PUT') {
          sent.push([url, JSON.parse(String(init.body))]);
          return refuse
            ? jsonResponse({ error: 'this cannot be used here: choose another', code: 'name_in_use' }, 409)
            : jsonResponse({ node: device });
        }
        if (url === '/api/nodes') return jsonResponse({ nodes: [device] });
        if (url.endsWith('/api/nodes/svrn-node-berlin')) return jsonResponse({ node: device });
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    renderNodesAsAdmin(['/nodes/svrn-node-berlin']);

    const card = await screen.findByTestId('device-connection');
    expect(card).toHaveTextContent('Not connected');
    expect(card).toHaveTextContent('Last contact: 1 hour ago');
    expect(card).toHaveTextContent('sudo docker start neronet-node');
    expect(screen.getByText('berlin.example.com')).toBeInTheDocument();

    const name = screen.getByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Office NAS');
    await user.click(screen.getByRole('button', { name: 'Save: Name' }));
    expect(await screen.findByText(/This name isn't available/)).toBeInTheDocument();
    refuse = false;
    await user.click(screen.getByRole('button', { name: 'Save: Name' }));
    expect(await screen.findByText('Name saved.')).toBeInTheDocument();
    expect(sent.at(-1)).toEqual(['/api/nodes/svrn-node-berlin', { name: 'Office NAS' }]);
  });
});

describe('a later read that fails', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the name being typed for a device', async () => {
    const device = { id: 'svrn-node-berlin', name: 'Berlin', overlay_ipv4: '100.64.10.7' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/nodes') return jsonResponse({ nodes: [device] });
        if (url.endsWith('/api/nodes/svrn-node-berlin')) return jsonResponse({ node: device });
        return jsonResponse({});
      })
    );
    const user = userEvent.setup();
    const { queryClient } = renderNodesAsAdmin(['/nodes/svrn-node-berlin']);
    const name = await screen.findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Office NAS');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 }))
    );
    await act(() => queryClient.refetchQueries());

    expect(await screen.findByText("Couldn't load the device")).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Office NAS');
  });
});
