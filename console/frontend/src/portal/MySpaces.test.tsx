import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MySpace, SpaceOffer } from '../services/queries/spaces';
import { failureText, freeGib, nameFor, spaceAddress } from '../services/spaceWords';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import MySpaces from './MySpaces';

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'usr-1', username: 'Anna Rossi' } }) }));

const HOME: SpaceOffer = { id: 'spp-1', name: 'Home', max_gib: 100, free_spaces: 0, free_gib: 0 };
const ANNA: MySpace = {
  id: 'spc-1',
  provider_id: 'spp-1',
  provider_name: 'Home',
  name: 'anna',
  size_gib: 20,
  status: 'open',
  failure: null,
  used_bytes: 1024 ** 3,
  created_at: '2026-12-24T10:00:00Z',
  host: 'fs.example.org',
  password: 'ready'
};
const PASSWORD = 'abcd-efgh-jkmn-pqrs-tuvw';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** How many answers, with their passwords and tokens, are still in memory. */
let held: () => number;

function renderWith(
  providers: SpaceOffer[],
  spaces: MySpace[],
  answer = () => json({ status: 'waiting' }, 201),
  services: unknown[] = []
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') return answer();
    return json(String(input).includes('/services/') ? { services } : { providers, spaces });
  });
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  held = () => client.getMutationCache().getAll().length;
  const view = renderUI(
    <QueryClientProvider client={client}>
      <MySpaces />
    </QueryClientProvider>
  );
  const sent = () => {
    const [path, init] = fetchMock.mock.calls.find(([, i]) => i?.method && i.method !== 'GET')!;
    return { path: String(path), body: JSON.parse(String(init?.body)) as unknown };
  };
  return { ...view, sent, fetchMock };
}

afterEach(() => vi.unstubAllGlobals());

describe('MySpaces', () => {
  it('is not there for whoever may not ask and has none', async () => {
    const { container } = renderWith([], []);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container.querySelector('section')).toBeNull();
  });

  it('asks with the name of the person, and only for what can be', async () => {
    const { sent } = renderWith([HOME], []);
    await userEvent.click(await screen.findByRole('button', { name: 'Request space' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('textbox', { name: /^Name/ })).toHaveValue('anna-rossi');
    const size = within(dialog).getByRole('textbox', { name: /^Size/ });
    const send = within(dialog).getByRole('button', { name: 'Request' });
    await userEvent.clear(size);
    await userEvent.type(size, '101');
    expect(send).toBeDisabled();
    await userEvent.clear(size);
    await userEvent.type(size, '30');
    await expectNoAxeViolations(document.body);
    await userEvent.click(send);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent()).toEqual({
      path: expect.stringMatching(/\/spaces$/) as string,
      body: { provider_id: 'spp-1', name: 'anna-rossi', size_gib: 30, reason: '' }
    });
  });

  it('says before the question how much needs no yes', async () => {
    renderWith([{ ...HOME, free_spaces: 2, free_gib: 50 }], [ANNA]);
    await userEvent.click(await screen.findByRole('button', { name: 'Request space' }));
    const size = within(screen.getByRole('dialog')).getByRole('textbox', { name: /^Size/ });
    expect(size).toHaveValue('30');
    expect(size).toHaveAccessibleDescription(/No approval needed up to 30 GB$/);
  });

  it('counts what is free as the server does', () => {
    const offer = { ...HOME, free_spaces: 2, free_gib: 50 };
    expect(freeGib(offer, [])).toBe(50);
    expect(freeGib({ ...offer, max_gib: 40 }, [])).toBe(40);
    expect(freeGib(offer, [{ ...ANNA, status: 'closed' }])).toBe(30);
    expect(
      freeGib(offer, [
        { ...ANNA, status: 'waiting' },
        { ...ANNA, status: 'failed' }
      ])
    ).toBe(50);
    expect(freeGib(offer, [{ ...ANNA, provider_id: 'spp-2' }])).toBe(50);
    expect(freeGib(offer, [ANNA, ANNA])).toBe(0);
    expect(freeGib(offer, [{ ...ANNA, size_gib: 60 }])).toBe(0);
    expect(freeGib(HOME, [])).toBe(0);
  });

  it('says of a name in use to choose another', () => {
    const t = ((key: string) => key) as unknown as Parameters<typeof failureText>[0];
    expect(failureText(t, 'space_exists')).toBe('failure.name');
  });

  it('shows how to open a space, and its password once', async () => {
    const { sent } = renderWith([HOME], [ANNA], () => json({ name: 'anna', password: PASSWORD }));
    expect(await screen.findByText(/1(\.0)? GB of 20 GB used/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open anna' }));
    await userEvent.click(screen.getByRole('radio', { name: 'iPhone or iPad' }));
    expect(screen.getByText('smb://fs.example.org/anna')).toBeInTheDocument();
    expect(screen.getByText(/Connect to Server/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByText('\\\\fs.example.org\\anna')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'mine');
    await userEvent.click(screen.getByRole('button', { name: 'Show the password' }));
    expect(await screen.findByText(PASSWORD)).toBeInTheDocument();
    expect(sent()).toEqual({
      path: expect.stringContaining('/spaces/spc-1/password') as string,
      body: { current_password: 'mine' }
    });
    await expectNoAxeViolations(document.body);
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Close' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText(PASSWORD)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: "I've saved it" }));
    await waitFor(() => expect(held()).toBe(0));
    await userEvent.click(screen.getByRole('button', { name: 'Open anna' }));
    expect(screen.queryByText(PASSWORD)).toBeNull();
  });

  it('says what happens to a space that cannot be opened', async () => {
    renderWith(
      [HOME],
      [
        { ...ANNA, status: 'waiting', used_bytes: null },
        { ...ANNA, id: 'spc-2', name: 'photos', status: 'failed', failure: 'name_taken', used_bytes: null },
        { ...ANNA, id: 'spc-3', name: 'old', status: 'closed' }
      ]
    );
    expect(await screen.findByText('Waiting')).toBeInTheDocument();
    expect(screen.getByText('Closed')).toBeInTheDocument();
    expect(screen.getByText(/An administrator has to approve it/)).toBeInTheDocument();
    expect(screen.getByText(/doesn't accept this name, or it's in use/)).toBeInTheDocument();
    expect(screen.getByText(/Your files are still on the server/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel request' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove from the list' }));
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/spaces/spc-2/request'),
      expect.objectContaining({ method: 'DELETE' })
    );
  });

  it('does not say that files are there when nobody knows', async () => {
    renderWith(
      [HOME],
      [
        { ...ANNA, status: 'closed', missing: true },
        { ...ANNA, id: 'spc-2', name: 'photos', status: 'closing', stuck: true }
      ]
    );
    expect(await screen.findByText(/The file server no longer knows it/)).toBeInTheDocument();
    expect(screen.getByText(/has to finish this on the file server/)).toBeInTheDocument();
    expect(screen.queryByText(/Your files are still on the server/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from the list' })).toBeNull();
  });

  it('proposes a name that a file server takes', () => {
    expect([nameFor('anna'), nameFor('admin'), nameFor('a'.repeat(30))]).toEqual([
      'anna',
      'admin-files',
      'a'.repeat(20)
    ]);
  });

  it('lets somebody without the password ask for a new one, and take that back', async () => {
    const given: MySpace = { ...ANNA, password: 'given' };
    const { fetchMock, unmount } = renderWith([HOME], [given]);
    await userEvent.click(await screen.findByRole('button', { name: 'Open anna' }));
    await userEvent.click(screen.getByRole('button', { name: 'Request new password' }));
    const newPassword = expect.stringContaining('/spaces/spc-1/new-password') as string;
    expect(fetchMock).toHaveBeenCalledWith(newPassword, expect.objectContaining({ method: 'POST' }));
    unmount();
    const { fetchMock: again } = renderWith([HOME], [{ ...given, password_asked_at: '2026-12-25T10:00:00Z' }]);
    await userEvent.click(await screen.findByRole('button', { name: 'Open anna' }));
    expect(screen.getByText(/An administrator will give it to you/)).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel request' }));
    expect(again).toHaveBeenCalledWith(newPassword, expect.objectContaining({ method: 'DELETE' }));
  });

  it.each([
    [{ available: true }, 'Away from home NeroNet has to be on.'],
    [{ available: false, needs_device: true }, /first add this device/],
    [{ available: false }, /opened away from the local network for now/]
  ])('says whether it opens away from home: %j', async (way, words) => {
    renderWith([HOME], [ANNA], undefined, [{ id: 'svc-1', granted: true, for_spaces: ['spp-1'], ...way }]);
    await userEvent.click(await screen.findByRole('button', { name: 'Open anna' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('writes the address as each computer takes it', () => {
    expect(spaceAddress(ANNA, 'windows')).toBe('\\\\fs.example.org\\anna');
    expect(spaceAddress(ANNA, 'ios')).toBe('smb://fs.example.org/anna');
  });
});
