import { QueryClientProvider } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { PersonGroups } from './PersonGroups';

const MARCO = { id: 'usr-marco', username: 'marco' };
const me = { id: 'agm-1', user_id: 'usr-marco', name: 'marco', devices: 1 };
const uses = (...names: string[]) => ({
  services: names.map((name) => ({ id: `svc-${name}`, name })),
  rules: [],
  unseen: false
});
const group = (id: string, name: string, part: object = {}) => ({
  id,
  name,
  description: '',
  members: [],
  uses: uses(),
  ...part
});

describe('PersonGroups', () => {
  let sent: Array<[string, unknown]>;
  let refused: boolean;

  beforeEach(() => {
    sent = [];
    refused = false;
    const groups = [
      group('g-games', 'Games', { uses: uses('Chess', 'Go') }),
      group('g-home', 'Home', { members: [me], uses: uses('Photos') }),
      group('g-media', 'Media', { members: [me], provider: { name: 'media', full_name: 'm', state: 'fine' } }),
      group('g-far', 'Far', { provider: { name: 'far', full_name: 'f', state: 'fine' } }),
      group('g-admins', 'Administrators of the server', { members: [me], follows: 'admins' }),
      group('g-users', 'whatever', { members: [], follows: 'users' })
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (url.endsWith('/preview')) return json({ closes: [], opens: [], total: 0 });
        if (init?.method && init.method !== 'GET') {
          sent.push([`${init.method} ${url.replace(/^.*\/api/, '')}`, JSON.parse(String(init.body ?? 'null'))]);
          return refused ? json({ error: 'x', code: 'group_too_large' }, 409) : json({ added: 1 }, 201);
        }
        return json({ groups });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = async () => {
    const view = renderUI(
      <MemoryRouter>
        <QueryClientProvider client={createQueryClient()}>
          <PersonGroups person={MARCO} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    await screen.findByText('Home');
    return view;
  };
  const choose = async (name: string) => {
    await userEvent.click(screen.getByRole('combobox', { name: /^Add to a group/ }));
    await userEvent.click(await screen.findByRole('option', { name }));
  };

  it('says which groups a person is in, and who decides where nobody here does', async () => {
    const { baseElement } = await show();
    const items = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual(['HomeRemove', 'MediaSynced with NeroID', 'AdministratorsBy role']);
    await expectNoAxeViolations(baseElement);
    await userEvent.click(screen.getByRole('combobox', { name: /^Add to a group/ }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['Games']);
  });

  it('says what a group opens before it puts somebody in', async () => {
    await show();
    await choose('Games');
    expect(screen.getByRole('status')).toHaveTextContent('Opens Chess, Go');
    expect(sent).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(sent).toEqual([['POST /groups/g-games/members', { members: [{ user_id: 'usr-marco' }] }]]);
  });

  it('keeps the choice and says why when the server refuses', async () => {
    refused = true;
    await show();
    await choose('Games');
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => /500 devices/.test(a.textContent ?? ''))).toBe(true);
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('Opens Chess, Go');
  });

  it('takes somebody out after a question', async () => {
    await show();
    await userEvent.click(screen.getByRole('button', { name: 'Remove marco from Home' }));
    const dialog = await screen.findByRole('dialog', { name: /Remove marco from Home/ });
    expect(sent).toEqual([]);
    const yes = within(dialog).getByRole('button', { name: 'Remove' });
    await vi.waitFor(() => expect(yes).toBeEnabled());
    await userEvent.click(yes);
    expect(sent).toEqual([['DELETE /groups/g-home/members/agm-1', null]]);
  });
});
