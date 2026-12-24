import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MySpace, SpaceOffer } from '../services/queries/spaces';
import { spaceAddress } from '../services/spaceWords';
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

function renderWith(providers: SpaceOffer[], spaces: MySpace[], answer = () => json({ status: 'waiting' }, 201)) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method && init.method !== 'GET' ? answer() : json({ providers, spaces })
  );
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
  return { ...view, sent };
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
    await userEvent.click(await screen.findByRole('button', { name: 'Ask for a space' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('textbox', { name: /^Name/ })).toHaveValue('anna-rossi');
    const size = within(dialog).getByRole('textbox', { name: /^Size/ });
    const send = within(dialog).getByRole('button', { name: 'Ask' });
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

  it('shows how to open a space, and its password once', async () => {
    const { sent } = renderWith([HOME], [ANNA], () => json({ name: 'anna', password: PASSWORD }));
    expect(await screen.findByText(/1(\.0)? GB of 20 GB used/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Open anna' }));
    await userEvent.click(screen.getByRole('radio', { name: 'iPhone or iPad' }));
    expect(screen.getByText('smb://fs.example.org/anna')).toBeInTheDocument();
    expect(screen.getByText(/Connect to Server/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Windows' }));
    expect(screen.getByText('\\\\fs.example.org\\anna')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/password/i), 'mine');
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
    await userEvent.click(screen.getByRole('button', { name: 'I have saved it' }));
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
    expect(await screen.findByText('Waiting for an administrator.')).toBeInTheDocument();
    expect(screen.getByText(/This name is in use on the file server/)).toBeInTheDocument();
    expect(screen.getByText(/Your files are still on the server/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Open/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Take it back' })).toBeInTheDocument();
  });

  it('writes the address as each computer takes it', () => {
    expect(spaceAddress(ANNA, 'windows')).toBe('\\\\fs.example.org\\anna');
    expect(spaceAddress(ANNA, 'ios')).toBe('smb://fs.example.org/anna');
  });
});
