import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../../i18n';
import AuthContext, { type AuthValue } from '../../../context/AuthContext';
import { createQueryClient } from '../../../services/queries/client';
import type { Member } from '../../../services/queries/members';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { MembersPanel } from './MembersPanel';

const person = (name: string, role: Member['role'], part: Partial<Member> = {}): Member => ({
  user_id: `usr-${name}`,
  username: name,
  email: `${name}@example.org`,
  role,
  status: 'active',
  platform_role: 'user',
  ...part
});
const DEVICES = [
  { id: 'n1', name: 'Phone', user_id: 'usr-marco', organization_id: 'org-1', role: 'CLIENT_ONLY' },
  { id: 'n2', name: 'Exit', user_id: 'usr-marco', organization_id: 'org-1', role: 'EXIT_BRIDGE' },
  { id: 'n3', name: 'Desk elsewhere', user_id: 'usr-marco', organization_id: 'org-2', role: 'CLIENT_ONLY' },
  { id: 'n4', name: 'Tablet', user_id: 'usr-sara', organization_id: 'org-1', role: 'CLIENT_ONLY' }
];

describe('MembersPanel', () => {
  let people: Member[];
  let sent: Array<[string, unknown]>;
  let answer: { status: number; body: unknown };

  beforeEach(() => {
    people = [
      person('sara', 'owner'),
      person('marco', 'member'),
      person('root', 'admin', { platform_role: 'super-admin' })
    ];
    sent = [];
    answer = { status: 200, body: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (init?.method && init.method !== 'GET') {
          sent.push([`${init.method} ${url}`, JSON.parse(String(init.body ?? 'null'))]);
          return json(answer.body, answer.status);
        }
        if (url.endsWith('/members')) return json({ members: people });
        if (url.includes('/organizations'))
          return json({ organizations: [{ id: 'org-1', name: 'Home', slug: 'home' }] });
        return json({ nodes: DEVICES });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (id = 'usr-sara', orgRole = 'owner') =>
    renderUI(
      <AuthContext.Provider
        value={
          {
            user: { id, username: id, role: 'user', org_role: orgRole, organization_id: 'org-1' },
            loading: false
          } as unknown as AuthValue
        }
      >
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter>
            <MembersPanel />
          </MemoryRouter>
        </QueryClientProvider>
      </AuthContext.Provider>
    );
  const remove = (name: string) => screen.findByRole('button', { name: `Remove ${name} from the network` });

  it('says what happens to each device before it removes somebody, and what happened after', async () => {
    const user = userEvent.setup();
    answer.body = { held: ['n1'], kept: ['n2'], account_suspended: true };
    const { container } = show();
    await user.click(await remove('marco'));
    const dialog = await screen.findByRole('dialog', { name: 'Remove marco from the network?' });
    expect(await within(dialog).findByText('This device stops until you approve it: Phone.')).toBeInTheDocument();
    expect(within(dialog).getByText(/stays on.*passes to an owner: Exit\./)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('elsewhere');
    expect(sent).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: 'Remove from the network' }));
    expect(await screen.findByText('marco is no longer in the network.')).toBeInTheDocument();
    expect(sent).toEqual([['DELETE /api/organizations/org-1/members/usr-marco', null]]);
    expect(screen.getByText(/1 device now waits for approval/)).toBeInTheDocument();
    expect(screen.getByText(/The account is suspended/)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole('button', { name: 'Put back' }));
    await waitFor(() =>
      expect(sent[1]).toEqual(['POST /api/organizations/org-1/members', { user_id: 'usr-marco', role: 'member' }])
    );
    await waitFor(() => expect(screen.queryByText('marco is no longer in the network.')).not.toBeInTheDocument());
  });

  it('explains why somebody cannot be removed, and says that nothing changed', async () => {
    const user = userEvent.setup();
    answer = { status: 409, body: { error: 'x', code: 'no_active_owner' } };
    show();
    await user.click(await remove('marco'));
    await user.click(await screen.findByRole('button', { name: 'Remove from the network' }));
    expect(await screen.findByText(/no active owner can take them/)).toBeInTheDocument();
    expect(screen.queryByText('marco is no longer in the network.')).not.toBeInTheDocument();
  });

  it('lets an owner change a role, and nobody their own', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('combobox', { name: 'Role of marco' }));
    await user.click(await screen.findByRole('option', { name: 'Auditor' }));
    await waitFor(() =>
      expect(sent).toEqual([['PUT /api/organizations/org-1/members/usr-marco', { role: 'auditor' }]])
    );
    expect(screen.queryByRole('combobox', { name: 'Role of sara' })).not.toBeInTheDocument();
  });

  it('offers an administrator no roles, no owner to remove, and never themselves or the platform administrator', async () => {
    people.push(person('luca', 'admin'));
    show('usr-luca', 'admin');
    expect(await remove('marco')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });
});
