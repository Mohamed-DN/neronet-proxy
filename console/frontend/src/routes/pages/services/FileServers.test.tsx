// @vitest-environment-options { "url": "https://console.example.org/" }
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FileServer, ManagedSpace } from '../../../services/queries/spaces';
import { actionButtons, expectNoAxeViolations, renderUI } from '../../../test/harness';
import FileServers from './FileServers';
import { WaitingRequests } from './WaitingRequests';

const TOKEN = `nfs_${'a'.repeat(43)}`;
const SPACE: ManagedSpace = {
  id: 'spc-1',
  provider_id: 'spp-1',
  name: 'anna',
  size_gib: 20,
  status: 'open',
  failure: null,
  used_bytes: 0,
  created_at: '2026-12-24T10:00:00Z',
  number: 1900000000,
  user_id: 'usr-anna',
  username: 'anna',
  reason: ''
};
const SERVER: FileServer = {
  id: 'spp-1',
  name: 'Home',
  host: 'fs.example.org',
  max_gib: 100,
  everyone_may_ask: false,
  service_id: null,
  last_seen_at: new Date().toISOString(),
  rights: [{ user_id: 'usr-anna', username: 'anna', free_spaces: 1, free_gib: 50 }],
  spaces: [SPACE]
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** How many answers, with their passwords and tokens, are still in memory. */
let held: () => number;

function renderWith(providers: FileServer[], mayDecide = true, answer: unknown = { token: TOKEN }, status = 200) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    init?.method && init.method !== 'GET'
      ? json(answer, status)
      : json(String(_input).includes('open-requests') ? { requests: [] } : { providers })
  );
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  held = () => client.getMutationCache().getAll().length;
  const { container } = renderUI(
    <QueryClientProvider client={client}>
      <WaitingRequests services={[]} mayDecide={mayDecide} />
      <FileServers services={[]} people={[{ id: 'usr-ben', username: 'ben' }]} mayDecide={mayDecide} />
    </QueryClientProvider>
  );
  const sent = () =>
    fetchMock.mock.calls
      .filter(([, init]) => init?.method && init.method !== 'GET')
      .map(([path, init]) => [
        init!.method,
        String(path).replace(/^.*\/spaces/, ''),
        JSON.parse(String(init?.body ?? 'null'))
      ]);
  return Object.assign(sent, { container });
}

afterEach(() => vi.unstubAllGlobals());

describe('FileServers', () => {
  it('says how to hear about the disks until its program brings them', async () => {
    renderWith([
      { ...SERVER, storage_alerts: false },
      { ...SERVER, id: 'spp-2', name: 'Attic', storage_alerts: true }
    ]);
    const home = within(await screen.findByRole('region', { name: 'Home' }));
    expect(home.getByText('sudo nerofs-spaces alerts on')).toBeInTheDocument();
    expect(screen.getAllByText('sudo nerofs-spaces alerts on')).toHaveLength(1);
  });

  it('connects a file server, with the word on backups, and shows the token once', async () => {
    const sent = renderWith([]);
    await userEvent.click(await screen.findByRole('button', { name: 'Add file server' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/NeroNet doesn't back up these files/)).toBeInTheDocument();
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Home');
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Address/ }), 'FS.example.org');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'mine');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Add file server' }));
    expect(await screen.findByText(TOKEN)).toBeInTheDocument();
    expect(screen.getByText('sudo nerofs-spaces connect https://console.example.org')).toBeInTheDocument();
    expect(sent()).toEqual([
      [
        'POST',
        '/providers',
        {
          name: 'Home',
          host: 'fs.example.org',
          max_gib: 100,
          everyone_may_ask: false,
          service_id: null,
          current_password: 'mine'
        }
      ]
    ]);
    expect(within(screen.getByRole('dialog')).queryByRole('button', { name: 'Close' })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(screen.getByText(TOKEN)).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText(TOKEN)).toBeNull();
    await waitFor(() => expect(held()).toBe(0));
  });

  it('answers a request', async () => {
    const sent = renderWith([{ ...SERVER, spaces: [{ ...SPACE, status: 'waiting', reason: 'photos' }] }]);
    expect(await screen.findByText('anna, 20 GB space anna on Home')).toBeInTheDocument();
    expect(screen.getByText('photos')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Approve space anna for anna' }));
    await waitFor(() => expect(sent()).toEqual([['POST', '/spc-1/decision', { approve: true }]]));
  });

  it('shows who waits for a new password, with the command that makes it', async () => {
    const sent = renderWith([{ ...SERVER, spaces: [{ ...SPACE, password_asked_at: '2026-12-25T10:00:00Z' }] }]);
    expect(await screen.findByText('anna, space anna on Home')).toBeInTheDocument();
    expect(screen.getByText('sudo nerofs-smb-bridge space-password anna')).toBeInTheDocument();
    await expectNoAxeViolations(sent.container);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(sent()).toEqual([['DELETE', '/spc-1/new-password', null]]));
  });

  it('says how a closed space is opened again, and puts away one that was not made', async () => {
    const closed: ManagedSpace = { ...SPACE, status: 'closed' };
    const failed: ManagedSpace = { ...SPACE, id: 'spc-2', name: 'ben', status: 'failed', failure: 'total_reached' };
    const sent = renderWith([{ ...SERVER, spaces: [closed, failed] }]);
    expect(await screen.findByText(/^sudo nerofs space open anna --id 1900000000 && /)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove from the list' }));
    await waitFor(() => expect(sent()).toEqual([['DELETE', '/spc-2/request', null]]));
  });

  it('says what is left to do by hand, and whose a space was', async () => {
    const stuck: ManagedSpace = {
      ...SPACE,
      status: 'closing',
      stuck: true,
      refused: { kind: 'close', why: 'not_ours' }
    };
    const missing: ManagedSpace = {
      ...SPACE,
      id: 'spc-2',
      name: 'old',
      status: 'closed',
      missing: true,
      user_id: null
    };
    const sent = renderWith([{ ...SERVER, spaces: [stuck, missing] }]);
    expect(await screen.findByText('sudo nerofs space close anna --id 1900000000')).toBeInTheDocument();
    expect(screen.getByText(/NeroNet can't close it, and it may still/)).toBeInTheDocument();
    expect(screen.getByText(/The file server no longer knows it/)).toBeInTheDocument();
    expect(screen.getByText(/anna, account deleted/)).toBeInTheDocument();
    expect(screen.queryByText(/How to reopen it, on the file server/)).toBeNull();
    const [first] = screen.getAllByRole('button', { name: 'Remove from the list' });
    await userEvent.click(first!);
    expect(sent()).toEqual([['DELETE', '/spc-1/request', null]]);
    await expectNoAxeViolations(sent.container);
  });

  it('shows how to close what is open there and unknown here', async () => {
    const { container } = renderWith([{ ...SERVER, unknown: [{ number: 1900000005, name: 'bruno' }] }]);
    expect(await screen.findByText(/If they aren't needed, close them there/)).toBeInTheDocument();
    expect(screen.getByText('sudo nerofs space close bruno --id 1900000005')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('asks for the own password only when the place changes', async () => {
    const sent = renderWith([SERVER]);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Home' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByLabelText(/password/i)).toBeNull();
    await userEvent.type(within(dialog).getByRole('textbox', { name: /^Address/ }), '2');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input, textarea, select' }), 'mine');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(sent()).toEqual([
        ['PATCH', '/providers/spp-1', { name: 'Home', max_gib: 100, host: 'fs.example.org2', current_password: 'mine' }]
      ])
    );
  });

  it('changes a file server where everybody may ask, without a password', async () => {
    const sent = renderWith([{ ...SERVER, everyone_may_ask: true }]);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Home' }));
    const dialog = screen.getByRole('dialog');
    const name = within(dialog).getByRole('textbox', { name: /^Name/ });
    await userEvent.clear(name);
    await userEvent.type(name, 'Cellar');
    expect(within(dialog).queryByLabelText(/password/i)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent()).toEqual([['PATCH', '/providers/spp-1', { name: 'Cellar', max_gib: 100 }]]));
  });

  it('says a refusal about the password when no field for it is shown', async () => {
    renderWith([SERVER], true, { error: 'Current password is required', code: 'own_password_needed' }, 400);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Home' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/^No changes were made\./)).toBeInTheDocument();
  });

  it('gives and takes rights', async () => {
    const sent = renderWith([SERVER]);
    expect(await screen.findByText('anna: 1 space without approval, up to 50 GB')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke permission for anna' }));
    await waitFor(() => expect(sent()).toEqual([['DELETE', '/providers/spp-1/people/usr-anna', null]]));
  });

  it('refuses a right of spaces without a size, or the other way round', async () => {
    const sent = renderWith([SERVER]);
    await userEvent.click(await screen.findByRole('button', { name: /^Add user/ }));
    const dialog = within(screen.getByRole('dialog'));
    await userEvent.click(dialog.getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'ben' }));
    const [count, size] = [/^Spaces/, /^Total GB/].map((name) => dialog.getByRole('textbox', { name }));
    const save = dialog.getByRole('button', { name: 'Save' });
    expect(save).toBeEnabled();
    await userEvent.clear(count!);
    await userEvent.type(count!, '1');
    expect(save).toBeDisabled();
    expect(size).toHaveAccessibleDescription('Enter 0 in both fields, or in neither.');
    await userEvent.clear(size!);
    await userEvent.type(size!, '20');
    await userEvent.click(save);
    await waitFor(() =>
      expect(sent()).toEqual([['PUT', '/providers/spp-1/people/usr-ben', { free_spaces: 1, free_gib: 20 }]])
    );
  });

  it('shows an auditor everything and no buttons', async () => {
    const { container } = renderWith([{ ...SERVER, last_seen_at: null }], false);
    expect(await screen.findByText('Not connected yet.')).toBeInTheDocument();
    expect(actionButtons()).toEqual([]);
    expect(screen.getByText('Administrators and the users you choose can make requests.')).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });
});
