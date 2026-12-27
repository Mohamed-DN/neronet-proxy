import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { createQueryClient } from '../../services/queries/client';
import type { AccessGroup } from '../../services/queries/groups';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import GroupsRoute from './GroupsRoute';

const family = (extra: Partial<AccessGroup> = {}): AccessGroup => ({
  id: 'agr-1',
  name: 'Family',
  description: '',
  members: [
    { id: 'm-1', user_id: 'u-anna', name: 'anna', devices: 2 },
    { id: 'm-2', node_id: 'n-tv', name: 'tv' }
  ],
  uses: {
    services: [{ id: 's-1', name: 'Photos' }],
    rules: [{ id: 'r-1', description: 'No printer', action: 'DROP', enabled: true }],
    unseen: false
  },
  ...extra
});
const unused = { services: [], rules: [], unseen: false };
const device = (id: string, name: string) => ({ id, name, overlay_ipv4: '100.64.0.1' });
const impact = {
  computed: true,
  devices: 2,
  summary: { pairs: 2, losing: 0, gaining: 1, unchanged: 1, reachable_before: 0, reachable_after: 1 },
  changes: [
    {
      source: device('n-phone', 'phone'),
      destination: device('n-nas', 'nas'),
      before: 'none',
      after: 'all',
      still_open: [],
      lost: [],
      gained: [{ protocol: 'TCP', start: 0, end: 65535 }]
    }
  ],
  truncated: false
};

let groups: AccessGroup[];
let connection: unknown;
let refuse: { status: number; body: unknown } | null;
let sent: Array<{ method: string; path: string; body: unknown }>;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  groups = [family()];
  connection = { configured: false };
  refuse = null;
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (path.endsWith('/preview')) return json(impact);
        return refuse ? json(refuse.body, refuse.status) : json({});
      }
      if (path === '/shared-sign-in/connection') return json(connection);
      if (path === '/groups') return json({ groups });
      if (path.startsWith('/organizations/org-1/members')) {
        return json({
          members: [
            { user_id: 'u-anna', username: 'anna' },
            { user_id: 'u-bruno', username: 'bruno' }
          ]
        });
      }
      if (path.startsWith('/nodes')) return json({ nodes: [device('n-tv', 'tv'), device('n-nas', 'nas')] });
      return json({ error: 'not found' }, 404);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

function renderPage(orgRole = 'admin', role = 'user') {
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false } });
  const auth = {
    user: { id: 'u-1', username: 'me', role, org_role: orgRole, organization_id: 'org-1' }
  } as unknown as AuthValue;
  return renderUI(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <AuthContext.Provider value={auth}>
          <GroupsRoute />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>
  );
}
const changes = () => sent.filter((s) => !s.path.endsWith('/preview'));

describe('the groups page', () => {
  it('shows who is in a group and what uses it', async () => {
    const { container } = renderPage();
    const card = await screen.findByTestId('group-agr-1');
    expect(within(card).getByText('anna')).toBeInTheDocument();
    expect(within(card).getByText('2 devices')).toBeInTheDocument();
    expect(within(card).getByText('Photos')).toBeInTheDocument();
    expect(within(card).getByText('No printer')).toBeInTheDocument();
    // Said to everybody and always, or it would say that there are some.
    await expectNoAxeViolations(container);
  });

  it('is only read by an auditor', async () => {
    renderPage('auditor');
    await screen.findByTestId('group-agr-1');
    expect(screen.queryAllByRole('button')).toEqual([expect.objectContaining({ tagName: 'BUTTON' })]);
    expect(screen.queryByRole('button', { name: /Take|Add|Delete|Rename|Create/ })).toBeNull();
  });

  it('makes a group with the people and devices chosen', async () => {
    groups = [];
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Create a group' }));
    const dialog = await screen.findByRole('dialog');
    const save = within(dialog).getByRole('button', { name: 'Create' });
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), ' Family ');
    await user.click(await within(dialog).findByRole('checkbox', { name: 'bruno (person)' }));
    await user.click(await within(dialog).findByRole('checkbox', { name: 'tv (device)' }));
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/groups',
        body: { name: 'Family', description: '', members: [{ user_id: 'u-bruno' }, { node_id: 'n-tv' }] }
      }
    ]);
  });

  it('says what adding does before it is saved, and offers only who is not in yet', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Add to Family' }));
    const dialog = await screen.findByRole('dialog');
    const bruno = await within(dialog).findByRole('checkbox', { name: 'bruno (person)' });
    expect(within(dialog).queryByRole('checkbox', { name: 'anna (person)' })).toBeNull();
    await user.click(bruno);
    expect(await within(dialog).findByText('phone')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.map((s) => [s.path, s.body])).toEqual([
      ['/groups/agr-1/preview', { add: [{ user_id: 'u-bruno' }] }],
      ['/groups/agr-1/members', { members: [{ user_id: 'u-bruno' }] }]
    ]);
  });

  it('says what somebody taken out reaches, and why a change was refused', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Take anna out of Family' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('nas')).toBeInTheDocument();
    refuse = { status: 404, body: { error: 'x', code: 'no_such_member' } };
    await user.click(within(dialog).getByRole('button', { name: 'Take out' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('They are not in the group any more.');
    expect(changes()).toEqual([{ method: 'DELETE', path: '/groups/agr-1/members/m-1', body: undefined }]);
  });

  it('asks nothing beforehand for a group that nothing uses', async () => {
    groups = [family({ uses: unused })];
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Take tv out of Family' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Take out' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.map((s) => s.path)).toEqual(['/groups/agr-1/members/m-2']);
  });

  it.each([
    ['used', family(), true],
    ['used by something unseen', family({ uses: { ...unused, unseen: true } }), true],
    ['unused', family({ uses: unused }), false]
  ])('deletes a group only when nothing uses it: %s', async (_name, group, held) => {
    groups = [group];
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Delete Family' }));
    const confirm = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' });
    if (held) {
      expect(confirm).toBeDisabled();
      return;
    }
    await user.click(confirm);
    await waitFor(() => expect(sent.map((s) => [s.method, s.path])).toEqual([['DELETE', '/groups/agr-1']]));
  });

  it('changes the name', async () => {
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Rename Family' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByRole('textbox', { name: /^Name/ });
    await user.clear(name);
    await user.type(name, 'Home');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual({ method: 'PUT', path: '/groups/agr-1', body: { name: 'Home', description: '' } });
  });

  describe('filled from NeroID', () => {
    const provider = (state: 'fine' | 'silent' | 'closed' | 'off') => ({
      name: 'photos',
      full_name: 'nero_neronet_open_photos@id.test',
      state,
      answered_at: '2026-12-26T10:00:00Z'
    });
    const connected = { configured: true, enabled: true, organization_id: 'org-1' };
    const empty = family({ members: [] });

    it('is offered for an empty group, to whoever may change the connection', async () => {
      connection = connected;
      groups = [empty, family({ id: 'agr-2', name: 'Full' })];
      const { unmount } = renderPage('admin', 'super-admin');
      expect(await screen.findByRole('button', { name: /^Fill from NeroID ?: Family/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Fill from NeroID ?: Full/ })).toBeNull();
      unmount();
      renderPage('admin');
      await screen.findByTestId('group-agr-1');
      expect(screen.queryByRole('button', { name: /NeroID/ })).toBeNull();
    });

    it('sends the short name, also when the whole one is pasted, with the password', async () => {
      connection = connected;
      groups = [empty];
      const { container } = renderPage('admin', 'super-admin');
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: /^Fill from NeroID ?: Family/ }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('never let your own way in depend on it');
      await user.click(within(dialog).getByRole('textbox', { name: /^Name of the key/ }));
      await user.paste('nero_neronet_open_photos@id.test');
      await user.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await expectNoAxeViolations(container);
      refuse = { status: 409, body: { error: 'x', code: 'provider_group_taken' } };
      await user.click(within(dialog).getByRole('button', { name: 'Fill from NeroID' }));
      expect(await within(dialog).findByText(/Another group is filled from that key/)).toBeInTheDocument();
      expect(sent.at(-1)).toEqual({
        method: 'PUT',
        path: '/shared-sign-in/groups/agr-1',
        body: { name: 'photos', current_password: 'secret' }
      });
    });

    it('is not changed by hand, and says what is wrong now', async () => {
      groups = [family({ provider: provider('silent') })];
      renderPage('admin', 'super-admin');
      const card = await screen.findByTestId('group-agr-1');
      expect(card).toHaveTextContent('Filled from NeroID: photos');
      expect(card).toHaveTextContent(/NeroID has not said who has the key since .*\d{2}:\d{2}/);
      expect(within(card).queryByRole('button', { name: /Take|Add/ })).toBeNull();
      const user = userEvent.setup();
      await user.click(within(card).getByRole('button', { name: /^No longer from NeroID ?: Family/ }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByRole('button', { name: 'Empty the group' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent).toEqual([
        { method: 'PUT', path: '/shared-sign-in/groups/agr-1', body: { name: null, current_password: '' } }
      ]);
    });
  });
});
