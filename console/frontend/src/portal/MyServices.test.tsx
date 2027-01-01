import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../context/AuthContext';
import { HERE } from '../i18n/hours';
import type { MyService } from '../services/queries/services';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import MyServices from './MyServices';
import { addressOf, pageOf } from './serviceAddress';

type Granted = Extract<MyService, { granted: true }>;

const PHOTOS: Granted = {
  id: 'svc-1',
  name: 'Photos',
  description: '',
  kind: 'web',
  granted: true,
  protocol: 'TCP',
  port: 2342,
  device_name: 'nas',
  host: 'nas.home.internal',
  address: '100.64.0.2',
  available: true,
  needs_device: false,
  expires_at: null
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function renderWith(services: MyService[] | null, { request = null as unknown, role = 'member' } = {}) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST') return json({ id: 'req-1' }, 201);
    if (String(_input).includes('/open-requests/mine')) return json({ request });
    return services ? json({ services }) : json({ error: 'down' }, 500);
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderUI(
    <QueryClientProvider client={client}>
      <AuthContext.Provider value={{ user: { id: 'u', username: 'anna', org_role: role } } as unknown as AuthValue}>
        <MyServices />
      </AuthContext.Provider>
    </QueryClientProvider>
  );
  return { fetchMock, ...view };
}

afterEach(() => vi.unstubAllGlobals());

describe('MyServices', () => {
  it('opens a page in a new tab', async () => {
    const { container } = renderWith([PHOTOS]);
    const link = await screen.findByRole('link', { name: 'Open Photos in a new tab' });
    expect(link).toHaveAttribute('href', 'http://nas.home.internal:2342/');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    await expectNoAxeViolations(container);
  });

  it('leaves out what only leads to a space of the person', async () => {
    renderWith([PHOTOS, { ...PHOTOS, id: 'svc-2', name: 'Files at home', for_spaces: ['spp-1'] }]);
    expect(await screen.findByText('Photos')).toBeInTheDocument();
    expect(screen.queryByText('Files at home')).toBeNull();
  });

  it('says how to write the addresses of a whole home, and those that have a name', async () => {
    const { container } = renderWith([
      {
        ...PHOTOS,
        name: 'Casa',
        kind: 'network',
        protocol: 'ALL',
        port: null,
        home: {
          network: '192.168.7.0/24',
          mapped: '100.113.7.0/24',
          things: [
            { name: 'nas', host: 'nas.casa.home.internal', home_address: '192.168.7.60', address: '100.113.7.60' }
          ]
        }
      }
    ]);
    expect(await screen.findByText('From outside, 192.168.7.x is 100.113.7.x.')).toBeInTheDocument();
    expect(screen.getByText('nas.casa.home.internal')).toBeInTheDocument();
    expect(screen.getByText('100.113.7.60')).toBeInTheDocument();
    expect(screen.queryByText(/null/)).toBeNull();
    await expectNoAxeViolations(container);
  });

  it('says what is missing instead of offering a link that cannot work', async () => {
    renderWith([{ ...PHOTOS, available: false, needs_device: true }]);
    expect(await screen.findByText('Choose your devices')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says when a resting service opens, and shows the hours of an open one', async () => {
    const hours = { days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00', time_zone: HERE };
    const { container } = renderWith([
      { ...PHOTOS, available: false, reason: 'hours', hours },
      { ...PHOTOS, id: 'svc-2', name: 'Films', hours }
    ]);
    expect(await screen.findAllByText('Open Mon-Fri 9:00-17:00')).toHaveLength(2);
    expect(screen.queryByText('Not reachable')).toBeNull();
    expect(screen.queryByRole('link', { name: /Photos/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Photos/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Films/ })).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('asks for a service', async () => {
    const { fetchMock } = renderWith([
      { id: 'svc-2', name: 'Films', description: '', kind: 'web', granted: false, asked: false }
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'Request access to Films' }));
    await userEvent.type(screen.getByRole('textbox', { name: /Reason/ }), 'Movie night');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [path, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(path)).toContain('/services/svc-2/requests');
    expect(JSON.parse(String(init?.body))).toEqual({ minutes: 1440, reason: 'Movie night' });
  });

  it('shows a waiting request, and takes it back', async () => {
    const { fetchMock } = renderWith([
      { id: 'svc-2', name: 'Films', description: '', kind: 'web', granted: false, asked: true }
    ]);
    expect(await screen.findByText('Request sent')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request access to Films' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'DELETE')).toBe(true));
    const [path] = fetchMock.mock.calls.find(([, i]) => i?.method === 'DELETE')!;
    expect(String(path)).toMatch(/\/services\/svc-2\/requests$/);
  });

  it('says that a request was refused, and lets the person ask again', async () => {
    renderWith([
      { id: 'svc-2', name: 'Films', description: '', kind: 'web', granted: false, asked: false, refused: true }
    ]);
    expect(await screen.findByText('Your request was rejected.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Request access to Films' }));
    expect(screen.getByRole('dialog', { name: 'Request access to Films' })).toBeInTheDocument();
  });

  it('tells an administrator that nobody has to answer, and asks them no reason', async () => {
    renderWith([
      { id: 'svc-2', name: 'Films', description: '', kind: 'web', granted: false, asked: false, at_once: true }
    ]);
    await userEvent.click(await screen.findByRole('button', { name: 'Request access to Films' }));
    expect(screen.getByText("You're an administrator, so access is immediate.")).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Reason/ })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Get access' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says that there is nothing, and lets the person ask in their own words', async () => {
    const { container, fetchMock } = renderWith([]);
    expect(await screen.findByText('No services assigned')).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole('button', { name: 'Request access' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('button', { name: 'Send request' })).toBeDisabled();
    await userEvent.type(dialog.getByLabelText(/^Service/), ' Proxmox ');
    await userEvent.click(dialog.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST') ?? [];
    expect(String(url)).toMatch(/\/services\/open-requests$/);
    expect(JSON.parse(String(init?.body))).toEqual({ wanted: 'Proxmox', reason: '' });
  });

  it.each([
    ['pending', 'Request sent', true],
    ['denied', 'Request rejected', false]
  ] as const)('shows a request of theirs that is %s', async (status, words, waits) => {
    renderWith([], { request: { id: 'orq-1', wanted: '<b>Proxmox</b>', status } });
    expect(await screen.findByText('<b>Proxmox</b>')).toBeInTheDocument();
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel request' }) !== null).toBe(waits);
    // One waits at a time.
    expect(screen.queryByRole('button', { name: 'Request access' }) === null).toBe(waits);
  });

  it('asks nothing of whoever gives the accesses, and is not there for them without services', async () => {
    const { container } = renderWith([], { role: 'owner' });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes('open-requests'))).toBe(false);
  });

  it('says so when it cannot tell', async () => {
    renderWith(null);
    expect(await screen.findByText(/^Couldn't load your services\. \S/)).toBeInTheDocument();
  });
});

describe('the address of a service', () => {
  it('takes the form its program reads', () => {
    const files = { ...PHOTOS, kind: 'files_smb' as const, port: 445 };
    expect(addressOf(files, 'windows')).toBe('\\\\nas.home.internal');
    expect(addressOf(files, 'ios')).toBe('smb://nas.home.internal');
    expect(addressOf({ ...files, folder: 'NeroFS/le foto' }, 'windows')).toBe('\\\\nas.home.internal\\NeroFS\\le foto');
    expect(addressOf({ ...files, folder: 'NeroFS/le foto' }, 'macos')).toBe('smb://nas.home.internal/NeroFS/le%20foto');
    expect(addressOf({ ...PHOTOS, kind: 'ssh', port: 2222 }, 'linux')).toBe('nas.home.internal:2222');
    expect(pageOf({ ...PHOTOS, kind: 'web_secure', port: 443 })).toBe('https://nas.home.internal/');
    expect(pageOf({ ...PHOTOS, kind: 'desktop', port: 7610 })).toBe('http://nas.home.internal:7610/');
    expect(pageOf({ ...PHOTOS, kind: 'desktop', port: 3389 })).toBeNull();
    expect(pageOf({ ...PHOTOS, kind: 'desktop', port: 7610, at_home: true })).toBeNull();
  });

  it('shows how to open a shared folder on each kind of device', async () => {
    renderWith([{ ...PHOTOS, name: 'Files', kind: 'files_smb', port: 445, folder: 'NeroFS' }]);
    await userEvent.click(await screen.findByRole('button', { name: 'Open Files' }));
    await userEvent.click(screen.getByRole('radio', { name: 'iPhone or iPad' }));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('smb://nas.home.internal/NeroFS')).toBeInTheDocument();
    expect(dialog.getByText(/Connect to Server/)).toBeInTheDocument();
    expect(dialog.getByText(/Use your file server name and password/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(dialog.getByText('\\\\nas.home.internal\\NeroFS')).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });

  it('says that opening a computer that sleeps wakes it', async () => {
    renderWith([{ ...PHOTOS, kind: 'files_smb', at_home: true, wakes: true }]);
    expect(await screen.findByText(/Opening it wakes it from sleep/)).toBeInTheDocument();
  });
});
