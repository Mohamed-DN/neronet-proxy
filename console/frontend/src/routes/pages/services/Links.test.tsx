import { webcrypto } from 'node:crypto';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../../context/AuthContext';
import { createQueryClient } from '../../../services/queries/client';
import type { Links, PageLink } from '../../../services/queries/links';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import ServicesRoute from '../ServicesRoute';

// The picture is tested where it is drawn; here what stands in it counts.
vi.mock('../../../devices/QrCode', () => ({
  QrCode: ({ value, label }: { value: string; label: string }) => (
    <pre role="img" aria-label={label}>
      {value}
    </pre>
  )
}));

const NAME = 'photos.casa.example.com';
const PHOTOS = {
  id: 'svc-1',
  node_id: 'n-nas',
  name: 'Photos',
  description: '',
  kind: 'web',
  protocol: 'TCP',
  port: 2342,
  requestable: false,
  device_name: 'nas',
  address: '100.127.0.2',
  host: NAME,
  device_blocked: false,
  page: { open: true, state: 'answers', keys: [], seen_key: null },
  access: [],
  requests: []
};
const PRINTER = { ...PHOTOS, id: 'svc-2', name: 'Printer', kind: 'printer', page: undefined };
const DOOR = {
  node_id: 'n-nas',
  name: 'nas',
  ready: true,
  ending: 'casa.example.com',
  ending_public: true,
  devices: []
};
const LINK: PageLink = {
  id: 'lnk-1',
  service: { id: 'svc-1', name: 'Photos' },
  name: NAME,
  ends_at: new Date(Date.now() + 2 * 3600_000 + 5_000).toISOString(),
  created_by: { id: 'u-me', name: 'anna' },
  last_used_at: null,
  open: true
};
const SERVER = { node_id: 'n-far', name: 'far-server' };
const ON: Links = {
  entrance: { ...SERVER, online: true, same_as_door: false, same_as_console: false },
  can_be_entrance: [SERVER, { node_id: 'n-two', name: 'second-server' }],
  links: [],
  can_make: true
};
const OFF: Links = { ...ON, entrance: null, can_make: false, reason: 'no_entrance' };

let links: Links | null;
let refuse: { status: number; body: unknown } | null;
let address: string | null;
let requests: Array<{ method: string; path: string; body: string }>;

const json = (body: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });

beforeEach(() => {
  links = ON;
  refuse = null;
  address = '203.0.113.7';
  requests = [];
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api(\/v1)?/, '');
      const method = init?.method ?? 'GET';
      requests.push({ method, path, body: String(init?.body ?? '') });
      if (method !== 'GET') {
        if (refuse) return json(refuse.body, refuse.status);
        if (method === 'DELETE') return json(null, 204);
        return method === 'PUT'
          ? json(links)
          : json({ link: LINK, dns: { name: NAME, type: 'A', value: address } }, 201);
      }
      if (path === '/services') return json({ services: [PHOTOS, PRINTER] });
      if (path === '/services/door') return json(DOOR);
      if (path === '/links' && links) return json(links);
      if (path.startsWith('/nodes')) return json({ nodes: [], total: 0 });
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

const changes = () => requests.filter(({ method }) => method !== 'GET');
const password = () => screen.getByLabelText(/password/i, { selector: 'input' });
const openDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: /^Create link ?: Photos$/ }));
  return screen.findByRole('dialog');
};
async function choose(field: RegExp, option: string) {
  await userEvent.click(screen.getByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

describe('a link to a page', () => {
  it('is made here: the server gets the hash, and the secret is in no request', async () => {
    const { container } = renderPage();
    const dialog = await openDialog();
    expect(within(dialog).getByText(/with this link can open the page and/)).toHaveTextContent(
      /Open it and check first/
    );
    await expectNoAxeViolations(container);
    await userEvent.type(password(), 'my password');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create' }));

    const url = (await screen.findByRole('img', { name: /QR code of the link/ })).textContent ?? '';
    const [, secret = ''] =
      /^https:\/\/photos\.casa\.example\.com\/\.neronet\/link#([A-Za-z0-9_-]{43})$/.exec(url) ?? [];
    expect(secret).toHaveLength(43);
    const raw = Uint8Array.from(atob(`${secret.replace(/-/g, '+').replace(/_/g, '/')}=`), (c) => c.charCodeAt(0));
    const digest = new Uint8Array(await webcrypto.subtle.digest('SHA-256', raw));
    const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(changes()).toHaveLength(1);
    expect(changes()[0]).toMatchObject({ method: 'POST', path: '/links' });
    expect(JSON.parse(changes()[0]!.body)).toEqual({
      service_id: 'svc-1',
      secret_sha256: hex,
      minutes: 180,
      password: 'my password'
    });
    // Neither as it stands in the link nor in another writing, in what was sent or kept.
    const said = JSON.stringify([requests, { ...localStorage }, { ...sessionStorage }, window.location.href]);
    const plain = Array.from(raw, (b) => b.toString(16).padStart(2, '0')).join('');
    for (const form of [secret, plain, btoa(String.fromCharCode(...raw))]) expect(said).not.toContain(form);

    const shown = screen.getByRole('dialog');
    expect(within(shown).getByText('This link is shown only once. Copy it now.')).toBeInTheDocument();
    expect(within(shown).getByText('203.0.113.7')).toBeInTheDocument();
    expect(within(shown).getByText(/The name becomes visible to anyone on the internet/)).toBeInTheDocument();
    // Escape would lose it for good.
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(shown).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.body.textContent).not.toContain(secret);
  });

  it('can be handed to the sharing of the phone', async () => {
    const share = vi.fn(async () => Promise.reject(new DOMException('closed', 'AbortError')));
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { share }));
    renderPage();
    await userEvent.click(within(await openDialog()).getByRole('button', { name: 'Create' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Share' }));
    expect(share).toHaveBeenCalledWith({ title: 'Photos', url: expect.stringContaining('/.neronet/link#') });
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
  });

  it('leaves the address record out once somebody has come in by that name, and names the device without an address', async () => {
    links = { ...ON, links: [{ ...LINK, id: 'lnk-0', last_used_at: new Date().toISOString() }] };
    const { unmount } = renderPage();
    await userEvent.click(within(await openDialog()).getByRole('button', { name: 'Create' }));
    await screen.findByText('This link is shown only once. Copy it now.');
    expect(screen.queryByText('DNS record for the domain')).toBeNull();
    unmount();
    links = ON;
    address = null;
    renderPage();
    await userEvent.click(within(await openDialog()).getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('the public address of far-server')).toBeInTheDocument();
  });

  it.each([
    [{ code: 'not_for_a_link', why: 'manages' }, /controls computers, the home, the network or accounts/],
    [{ code: 'not_for_a_link', why: 'something new' }, /Only a web page/],
    [{ code: 'dns_silent', problem: 'dns_silent' }, /domain's name servers aren't answering/],
    [{ code: 'foreign_certificates', problem: 'open_caa' }, /Remove the CAA records/],
    [{ code: 'too_many_links_for_service' }, /This page already has 5 links/],
    [{ code: 'own_password_wrong' }, /Incorrect password/]
  ])('says why it was refused: %o', async (body, words) => {
    refuse = { status: 409, body: { error: 'no', ...body } };
    renderPage();
    await userEvent.click(within(await openDialog()).getByRole('button', { name: 'Create' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    // The places for the errors of the fields are there and empty.
    expect(screen.getAllByRole('alert').filter((one) => one.textContent)).toHaveLength(1);
  });

  it('is offered for pages only, to administrators, and not by an older server', async () => {
    const { unmount } = renderPage();
    await screen.findByRole('button', { name: /^Create link ?: Photos$/ });
    expect(screen.queryByRole('button', { name: /^Create link ?: Printer$/ })).toBeNull();
    unmount();
    requests = [];
    const member = renderPage('member');
    await screen.findByText('Photos');
    expect(screen.queryByRole('button', { name: /^Create link/ })).toBeNull();
    expect(requests.some(({ path }) => path === '/links')).toBe(false);
    member.unmount();
    links = null;
    renderPage();
    await screen.findByTestId('door');
    await waitFor(() => expect(requests.some(({ path }) => path === '/links')).toBe(true));
    expect(screen.queryByRole('button', { name: /^Create link/ })).toBeNull();
    expect(screen.queryByTestId('entrance')).toBeNull();
  });

  it('explains how to switch links on instead of failing, and leads there', async () => {
    links = OFF;
    renderPage();
    const dialog = await openDialog();
    expect(within(dialog).getByText(/Links are off/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Create' })).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Go to “Link gateway”' }));
    await waitFor(() => expect(screen.getByTestId('entrance')).toHaveFocus());
  });

  it.each([
    ['signed_list', /owner's signature/],
    ['no_door', /No device serves HTTPS pages/],
    ['same_machine', /Choose another/],
    ['old_program', /Update both/],
    ['foreign_certificates', /CAA records/],
    ['records_unread', /name servers haven't answered for three days\. NeroNet/],
    ['no_certificate', /NeroNet's automatic certificate for the pages is/],
    ['tomorrow', /Reload the page/]
  ])('has words for the reason %s', async (reason, words) => {
    links = { ...ON, can_make: false, reason };
    renderPage();
    expect(within(await openDialog()).getByText(words)).toBeInTheDocument();
  });
});

describe('the links of a service', () => {
  it('stand under it with their end, their maker, their last use, and are taken back', async () => {
    links = {
      ...ON,
      links: [LINK, { ...LINK, id: 'lnk-2', open: false, last_used_at: new Date(Date.now() - 3600_000).toISOString() }]
    };
    const { container } = renderPage();
    const card = await screen.findByTestId('service-svc-1');
    expect(await within(card).findAllByText('expires in 2 hours')).toHaveLength(2);
    expect(within(card).getAllByText('Created by anna')).toHaveLength(2);
    expect(within(card).getByText('Never used')).toBeInTheDocument();
    expect(within(card).getByText('Last used: 1 hour ago')).toBeInTheDocument();
    expect(within(card).getAllByText('Not accessible')).toHaveLength(1);
    expect(within(card).getByText(/Check “Access rules”/)).toBeInTheDocument();
    expect(within(screen.getByTestId('service-svc-2')).queryByText('Links')).toBeNull();
    await expectNoAxeViolations(container);
    await userEvent.click(within(card).getByRole('button', { name: /^Remove the link for Photos/ }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(changes()).toEqual([{ method: 'DELETE', path: '/links/lnk-2', body: '' }]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('the entrance for links', () => {
  const card = () => screen.findByTestId('entrance');

  it('is off without a warning, and is chosen with the password', async () => {
    links = OFF;
    const { container } = renderPage();
    expect(within(await card()).getByText('Off')).toBeInTheDocument();
    expect((await card()).querySelector('.text-warning')).toBeNull();
    await userEvent.click(within(await card()).getByRole('button', { name: 'Select device' }));
    await choose(/^Device/, 'far-server');
    expect(screen.getByText(/far-server can't reach other devices/)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await userEvent.type(password(), 'secret');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(changes()).toHaveLength(1));
    expect(changes()[0]).toMatchObject({ method: 'PUT', path: '/links/entrance' });
    expect(JSON.parse(changes()[0]!.body)).toEqual({ node_id: 'n-far', password: 'secret' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('is switched off again, saying which links end', async () => {
    links = { ...ON, links: [LINK, { ...LINK, id: 'lnk-2' }] };
    renderPage();
    expect(within(await card()).getByText('far-server')).toBeInTheDocument();
    expect(within(await card()).queryByText('Off')).toBeNull();
    await userEvent.click(within(await card()).getByRole('button', { name: 'Change' }));
    await choose(/^Device/, 'None (links off)');
    expect(
      screen.getByText(/far-server stays blocked until you unblock it.*The 2 active links will stop working\./)
    ).toBeInTheDocument();
    refuse = { status: 409, body: { error: 'no', code: 'same_machine' } };
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Choose another/)).toBeInTheDocument();
    expect(JSON.parse(changes()[0]!.body)).toEqual({ node_id: null, password: '' });
  });

  it('says what is wrong with the device that was chosen', async () => {
    const entrance = { ...ON.entrance!, online: false };
    links = { ...ON, entrance };
    const first = renderPage();
    expect(within(await card()).getByText(/no link opens/)).toBeInTheDocument();
    first.unmount();
    for (const [unfit, text] of [
      ['blocked', /is blocked\. Unblock it/],
      ['gateway', /Phones connect through/],
      ['no_address', /no address on the network yet/],
      [undefined, /can't be the link gateway now/]
    ] as const) {
      links = { ...ON, entrance: { ...entrance, unfit }, can_make: false, reason: 'no_entrance' };
      const second = renderPage();
      expect(within(await card()).getByText(text)).toBeInTheDocument();
      second.unmount();
    }
    links = { ...ON, entrance: { ...ON.entrance!, same_as_console: null } };
    renderPage();
    expect(within(await card()).getByText(/check it yourself/)).toBeInTheDocument();
  });

  it('tells the next step where no device can be it, and stays away where there is no page to share', async () => {
    links = { ...OFF, can_be_entrance: [] };
    const { unmount } = renderPage();
    expect(within(await card()).getByText(/No suitable device/)).toBeInTheDocument();
    expect(within(await card()).queryByRole('button', { name: 'Select device' })).toBeNull();
    unmount();
    links = { ...OFF, reason: 'no_door' };
    renderPage();
    await screen.findByRole('button', { name: /^Create link/ });
    expect(screen.queryByTestId('entrance')).toBeNull();
  });
});

describe('a later read that fails', () => {
  it('keeps the form of a new link', async () => {
    const { client } = renderPage();
    await openDialog();
    await userEvent.type(password(), 'typed');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 }))
    );
    await act(() => client.refetchQueries());

    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(password()).toHaveValue('typed');
  });
});
