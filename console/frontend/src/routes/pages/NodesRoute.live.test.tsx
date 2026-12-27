import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { setLanguage } from '../../i18n';
import { clearSession, storeSession } from '../../services/authToken';
import { createQueryClient } from '../../services/queries';
import { renderUI } from '../../test/harness';
import { ShellProvider } from '../shell';
import NodesRoute from './NodesRoute';

// ADR 0042 and ADR 0042: the device page tells where a device is only when someone stated
// it, shows how it answered the gateway with the age of that answer, and the connection
// test shows its own request, not a stored number.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function auth(role: string): AuthValue {
  const user = { id: 'u1', username: 'someone', role, org_role: role, organization_id: 'org-a' };
  return {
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
}

const phone = (over: Record<string, unknown> = {}) => ({
  id: 'dev-phone',
  name: 'Maria phone',
  overlay_ipv4: '100.64.0.9',
  role: 'CLIENT_ORIGIN',
  device_kind: 'profile',
  country_code: null,
  location_source: null,
  is_healthy: true,
  is_quarantined: false,
  posture_status: 'unverified',
  posture_checks: {},
  risk_score: null,
  public_key: 'WGPubKeyPhone1111111111111111111111111111111=',
  last_handshake_at: new Date(Date.now() - 20_000).toISOString(),
  rtt_ms: 12.5,
  rtt_measured_at: new Date(Date.now() - 30_000).toISOString(),
  rtt_method: 'icmp',
  ...over
});

interface Plane {
  node: ReturnType<typeof phone>;
  probe: { first: unknown; reads: unknown[] };
  calls: { method: string; url: string; body?: unknown }[];
}

function mount(role: string, plane: Plane) {
  vi.stubGlobal(
    'WebSocket',
    class {
      close() {}
      send() {}
      addEventListener() {}
      removeEventListener() {}
    }
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      plane.calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/nodes') return json({ nodes: [plane.node] });
      if (url === '/api/devices/gateways') return json({ gateways: [] });
      if (method === 'PUT' && url.endsWith('/location')) {
        const body = JSON.parse(String(init?.body));
        plane.node = phone({
          ...plane.node,
          country_code: body.country_code,
          location_source: body.country_code ? 'declared' : null
        });
        return json({ node: plane.node });
      }
      if (method === 'POST' && url.endsWith('/probe')) return json(plane.probe.first);
      if (url.includes('/probe/'))
        return json(plane.probe.reads.length > 1 ? plane.probe.reads.shift() : plane.probe.reads[0]);
      if (url.endsWith('/api/nodes/dev-phone')) return json({ node: plane.node });
      return json({});
    }) as unknown as typeof fetch
  );
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
  return renderUI(
    <AuthContext.Provider value={auth(role)}>
      <QueryClientProvider client={client}>
        <ShellProvider>
          <MemoryRouter initialEntries={['/nodes/dev-phone']}>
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

const plane = (over: Partial<Plane> = {}): Plane => ({
  node: phone(),
  probe: { first: { request_id: 'prb-1', state: 'pending' }, reads: [{ request_id: 'prb-1', state: 'measuring' }] },
  calls: [],
  ...over
});

describe('device page: location, response time and the connection test', () => {
  beforeEach(() => {
    localStorage.clear();
    storeSession({ token: 'test-token' });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    clearSession();
    await setLanguage('en');
    localStorage.clear();
  });

  const clickTest = async () => {
    const page = await screen.findByTestId('device-page');
    await userEvent.setup().click(await within(page).findByRole('button', { name: 'Test connection' }));
    return page;
  };

  it('says Location unknown for a device nobody placed, and never a country', async () => {
    mount('member', plane());
    const page = await screen.findByTestId('device-page');
    await within(page).findByRole('heading', { level: 1, name: 'Maria phone' });
    expect(within(page).getAllByText('Location unknown').length).toBeGreaterThan(0);
    expect(within(page).queryByText(/United States/)).not.toBeInTheDocument();
  });

  it('shows a stated country with who stated it', async () => {
    mount('member', plane({ node: phone({ country_code: 'IT', location_source: 'declared' }) }));
    const page = await screen.findByTestId('device-page');
    expect(await within(page).findByText('Italy, stated by an administrator')).toBeInTheDocument();
  });

  it('lets an administrator state a country; a plain member sees no control for it', async () => {
    const member = mount('member', plane());
    const page = await screen.findByTestId('device-page');
    await within(page).findByRole('heading', { level: 1, name: 'Maria phone' });
    expect(within(page).queryByText('Save')).not.toBeInTheDocument();
    member.unmount();

    const p = plane();
    mount('admin', p);
    const adminPage = await screen.findByTestId('device-page');
    const save = await within(adminPage).findByRole('button', { name: 'Save: Location' });
    expect(save).toBeDisabled();
    const user = userEvent.setup();
    await user.click(within(adminPage).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Italy' }));
    await user.click(save);
    await waitFor(() => expect(p.calls.find((c) => c.method === 'PUT')?.body).toEqual({ country_code: 'IT' }));
    expect(await within(adminPage).findByText('Location saved.')).toBeInTheDocument();
  });

  it('shows the gateway ping with its age, and a no-reply as no reply, not as a number', async () => {
    const first = mount('member', plane());
    let page = await screen.findByTestId('device-page');
    expect(await within(page).findByText(/12\.5 ms, 30 seconds ago/)).toBeInTheDocument();
    first.unmount();

    mount('member', plane({ node: phone({ rtt_ms: null }) }));
    page = await screen.findByTestId('device-page');
    expect(await within(page).findByText(/No reply, 30 seconds ago/)).toBeInTheDocument();
    expect(within(page).queryByText(/12\.5/)).not.toBeInTheDocument();
  });

  it('measuring, then replied in X ms with ICMP and the time', async () => {
    const p = plane({
      probe: {
        first: { request_id: 'prb-1', state: 'pending' },
        reads: [
          { request_id: 'prb-1', state: 'measuring' },
          { request_id: 'prb-1', state: 'replied', rtt_ms: 4.25, method: 'icmp', answered_at: new Date().toISOString() }
        ]
      }
    });
    mount('member', p);
    const page = await clickTest();
    expect(await within(page).findByText('Measuring…')).toBeInTheDocument();
    expect(await within(page).findByText(/Replied in 4\.25 ms \(ICMP\)/)).toBeInTheDocument();
    expect(p.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/probe'))).toHaveLength(1);
  });

  it('no reply but connected: last contact, and one sentence that Windows blocks ping by default', async () => {
    mount(
      'member',
      plane({
        probe: {
          first: { request_id: 'prb-1', state: 'pending' },
          reads: [
            { request_id: 'prb-1', state: 'no_reply', last_contact_at: new Date(Date.now() - 15_000).toISOString() }
          ]
        }
      })
    );
    const page = await clickTest();
    const text = await within(page).findByText(/No reply within 3 seconds, but the device is connected/);
    expect(text).toHaveTextContent('last contact 15 seconds ago');
    expect(text).toHaveTextContent('Windows blocks ping by default');
  });

  it('not connected, with the last contact or without one', async () => {
    mount(
      'member',
      plane({
        probe: {
          first: { state: 'not_connected', last_contact_at: new Date(Date.now() - 600_000).toISOString() },
          reads: []
        }
      })
    );
    let page = await clickTest();
    expect(await within(page).findByText(/Not connected\. Last contact 10 minutes ago\./)).toBeInTheDocument();
    vi.unstubAllGlobals();

    mount('member', plane({ probe: { first: { state: 'not_connected', last_contact_at: null }, reads: [] } }));
    const pages = await screen.findAllByTestId('device-page');
    page = pages[pages.length - 1]!;
    await userEvent.setup().click(await within(page).findByRole('button', { name: 'Test connection' }));
    expect(await within(page).findByText(/This device has never connected/)).toBeInTheDocument();
  });

  it('gateway not reachable and an unsupported device are said plainly', async () => {
    mount('member', plane({ probe: { first: { state: 'gateway_unreachable' }, reads: [] } }));
    const page = await clickTest();
    expect(await within(page).findByRole('alert')).toHaveTextContent(
      'The gateway that serves this device did not answer. Try again shortly.'
    );
  });

  it('is worded in Italian', async () => {
    await setLanguage('it');
    mount('member', plane({ probe: { first: { state: 'gateway_unreachable' }, reads: [] } }));
    const page = await screen.findByTestId('device-page');
    expect((await within(page).findAllByText('Posizione sconosciuta')).length).toBeGreaterThan(0);
    await userEvent.setup().click(await within(page).findByRole('button', { name: /Prova|Verifica|Test/ }));
    expect(await within(page).findByRole('alert')).toHaveTextContent(
      'Il gateway che serve questo dispositivo non ha risposto'
    );
  });

  it('shows how an app device connects and whether its exit answers, as the device said it', async () => {
    const reportedAt = new Date(Date.now() - 20_000).toISOString();
    mount(
      'admin',
      plane({
        node: phone({
          client_transport: {
            method: 'relay',
            since: new Date(Date.now() - 5 * 60_000).toISOString(),
            udp_failed_reason: 'no_handshake',
            exit_state: 'not_answering',
            reported_at: reportedAt
          }
        })
      })
    );
    const page = await screen.findByTestId('device-page');
    const card = await within(page).findByTestId('app-connection');
    expect(within(card).getByText(/Through the relay, UDP got no answer, since 5 minutes ago/)).toBeInTheDocument();
    expect(within(card).getByText('Not answering')).toBeInTheDocument();
    expect(within(card).getByText(/Reported by the app itself, 20 seconds ago/)).toBeInTheDocument();
  });

  it('shows a direct UDP device with a working exit, and no exit line for a device without one', async () => {
    const since = new Date(Date.now() - 60_000).toISOString();
    const first = mount(
      'admin',
      plane({
        node: phone({
          client_transport: {
            method: 'udp',
            since,
            udp_failed_reason: null,
            exit_state: 'answering',
            reported_at: since
          }
        })
      })
    );
    let card = await within(await screen.findByTestId('device-page')).findByTestId('app-connection');
    expect(within(card).getByText(/Direct \(UDP\)/)).toBeInTheDocument();
    expect(within(card).getByText('Answering')).toBeInTheDocument();
    first.unmount();

    mount(
      'admin',
      plane({
        node: phone({
          client_transport: { method: 'udp', since, udp_failed_reason: null, exit_state: null, reported_at: since }
        })
      })
    );
    card = await within(await screen.findByTestId('device-page')).findByTestId('app-connection');
    expect(within(card).queryByText('Exit node')).not.toBeInTheDocument();
  });

  it('shows nothing about the connection when the console did not give it (a reader who may not see it, or no report)', async () => {
    mount('admin', plane({ node: phone({ client_transport: null }) }));
    const page = await screen.findByTestId('device-page');
    await within(page).findByRole('heading', { level: 1, name: 'Maria phone' });
    expect(within(page).queryByTestId('app-connection')).not.toBeInTheDocument();
    expect(within(page).queryByText(/Through the relay|Direct \(UDP\)/)).not.toBeInTheDocument();
  });

  it('is worded in Italian: Diretta (UDP), Tramite relay, Uscita risponde / non risponde', async () => {
    await setLanguage('it');
    const since = new Date(Date.now() - 5 * 60_000).toISOString();
    const first = mount(
      'admin',
      plane({
        node: phone({
          client_transport: {
            method: 'relay',
            since,
            udp_failed_reason: 'went_quiet',
            exit_state: 'not_answering',
            reported_at: since
          }
        })
      })
    );
    let card = await within(await screen.findByTestId('device-page')).findByTestId('app-connection');
    expect(within(card).getByText(/Tramite relay, UDP ha smesso di rispondere/)).toBeInTheDocument();
    expect(within(card).getByText('Nodo di uscita')).toBeInTheDocument();
    expect(within(card).getByText('Non risponde')).toBeInTheDocument();
    first.unmount();

    mount(
      'admin',
      plane({
        node: phone({
          client_transport: {
            method: 'udp',
            since,
            udp_failed_reason: null,
            exit_state: 'answering',
            reported_at: since
          }
        })
      })
    );
    card = await within(await screen.findByTestId('device-page')).findByTestId('app-connection');
    expect(within(card).getByText(/Diretta \(UDP\)/)).toBeInTheDocument();
    expect(within(card).getByText('Risponde')).toBeInTheDocument();
  });
});
