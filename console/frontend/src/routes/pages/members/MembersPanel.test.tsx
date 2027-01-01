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
  { id: 'n4', name: 'Tablet', user_id: 'usr-sara', organization_id: 'org-1', role: 'CLIENT_ONLY' },
  {
    id: 'n5',
    name: 'Lost',
    user_id: 'usr-marco',
    organization_id: 'org-1',
    is_quarantined: true,
    quarantine_reason: 'x'
  }
];

describe('MembersPanel', () => {
  let devices: unknown[];
  let people: Member[];
  let sent: Array<[string, unknown]>;
  let answer: { status: number; body: unknown };
  let wait: Promise<void> | undefined;
  let away: Array<Pick<Member, 'user_id' | 'username' | 'email'>>;

  beforeEach(() => {
    people = [
      person('sara', 'owner'),
      person('marco', 'member'),
      person('root', 'admin', { platform_role: 'super-admin' })
    ];
    sent = [];
    devices = DEVICES;
    away = [];
    wait = undefined;
    answer = { status: 200, body: {} };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const json = (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        if (init?.method && init.method !== 'GET') {
          sent.push([`${init.method} ${url}`, JSON.parse(String(init.body ?? 'null'))]);
          await wait;
          return json(answer.body, answer.status);
        }
        if (url.includes('/services/people/'))
          return json({
            person: { id: 'usr-marco', name: 'marco', role: 'member' },
            devices: [],
            nobodys: [],
            groups: []
          });
        if (url.endsWith('/services')) return json({ services: [] });
        if (url.endsWith('/members')) return json({ members: people });
        if (url.endsWith('/removed-members')) return json({ removed: away });
        if (url.includes('/organizations'))
          return json({ organizations: [{ id: 'org-1', name: 'Home', slug: 'home' }] });
        return json({ nodes: devices });
      })
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const show = (id = 'usr-sara', orgRole = 'owner', role = 'user') =>
    renderUI(
      <AuthContext.Provider
        value={
          {
            user: { id, username: id, role, org_role: orgRole, organization_id: 'org-1' },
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

  it('leads from a person to what they may open, for who gives accesses', async () => {
    const user = userEvent.setup();
    const { unmount } = show();
    await user.click(await screen.findByRole('button', { name: 'Grant access to marco' }));
    expect(await screen.findByRole('dialog', { name: 'Grant access to marco' })).toBeInTheDocument();
    unmount();
    show('usr-net', 'network_admin');
    await screen.findByText('marco');
    expect(screen.queryByRole('button', { name: /^Grant access/ })).toBeNull();
  });

  it('says what happens to each device before it removes somebody, and what happened after', async () => {
    const user = userEvent.setup();
    // Somebody made them an auditor after this page read the list: that role is the one to give back.
    answer.body = {
      role: 'auditor',
      held: ['n1'],
      kept: ['n2'],
      account_suspended: true,
      left_blocking: [{ id: 'g', name: 'Guests' }]
    };
    const { container } = show();
    await user.click(await remove('marco'));
    const dialog = await screen.findByRole('dialog', { name: 'Remove marco from the network?' });
    expect(await within(dialog).findByText('This device stops until you approve it: Phone.')).toBeInTheDocument();
    expect(within(dialog).getByText(/stays on and passes to an owner.*: Exit\./)).toBeInTheDocument();
    expect(within(dialog).getByText('Blocked or rejected devices stay as they are: Lost.')).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent('elsewhere');
    expect(sent).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: 'Remove from the network' }));
    expect(await screen.findByText('marco is no longer on the network.')).toBeInTheDocument();
    expect(sent).toEqual([['DELETE /api/organizations/org-1/members/usr-marco', null]]);
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
    expect(screen.getByText(/1 device is waiting for approval/)).toBeInTheDocument();
    expect(screen.getByText(/Their account is deactivated, because it belonged to/)).toBeInTheDocument();
    expect(screen.getByText(/a rule blocks: Guests\./)).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() =>
      expect(sent[1]).toEqual(['POST /api/organizations/org-1/members', { user_id: 'usr-marco', role: 'auditor' }])
    );
    await waitFor(() => expect(screen.queryByText('marco is no longer on the network.')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Network members' })).toHaveFocus());
    expect(screen.getByText(/Their devices are still waiting/)).toBeInTheDocument();
  });

  it('blocks somebody after saying what stops, and says what is left to do when it is lifted', async () => {
    const user = userEvent.setup();
    answer.body = { held: [], kept: [], ended_keys: ['Home automation'] };
    const { unmount } = show();
    await user.click(await screen.findByRole('button', { name: 'Block marco' }));
    const dialog = await screen.findByRole('dialog', { name: 'Block marco?' });
    expect(await within(dialog).findByText('This device stops until you approve it: Phone.')).toBeInTheDocument();
    expect(within(dialog).getByText(/Nothing changes outside NeroNet/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Block' }));
    expect(await screen.findByText('marco is blocked.')).toBeInTheDocument();
    expect(screen.getByText(/^These API keys stopped working: Home automation/)).toBeInTheDocument();
    expect(sent).toEqual([['POST /api/organizations/org-1/members/usr-marco/block', null]]);
    unmount();

    people = [person('marco', 'member', { status: 'suspended', blocked_here: true }), person('ada', 'member')];
    people[1] = { ...people[1]!, status: 'suspended', blocked_here: null };
    answer.body = { waiting: 1, spaces: ['marco'] };
    show();
    await user.click(await screen.findByRole('button', { name: 'Unblock marco' }));
    expect(screen.queryByRole('button', { name: 'Unblock ada' })).not.toBeInTheDocument();
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Unblock' }));
    expect(await screen.findByText('marco can sign in again.')).toBeInTheDocument();
    expect(screen.getByText(/The space marco is still closed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /How to reopen it, on the file server/ })).toHaveAttribute(
      'href',
      '/services'
    );
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
  });

  it('keeps who was removed in a list, to put back at any time', async () => {
    away = [{ user_id: 'usr-luca', username: 'luca', email: null }];
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Restore luca to the network' }));
    await waitFor(() =>
      expect(sent).toEqual([['POST /api/organizations/org-1/members', { user_id: 'usr-luca', role: 'member' }]])
    );
  });

  it('takes a lost code app away, by an owner and for a member', async () => {
    people = [
      person('sara', 'owner', { has_authenticator: true }),
      person('ugo', 'owner', { has_authenticator: true }),
      person('marco', 'member', { has_authenticator: true })
    ];
    show();
    await userEvent.click(await screen.findByRole('button', { name: /authenticator app of marco/ }));
    expect(screen.queryByRole('button', { name: /authenticator app of ugo/, hidden: true })).not.toBeInTheDocument();
    await userEvent.type(await screen.findByLabelText(/password/i), 'mine');
    await userEvent.type(screen.getByLabelText(/Your verification code/), '123456');
    answer = { status: 403, body: { error: 'no', code: 'own_authenticator_needed' } };
    await userEvent.click(screen.getByRole('button', { name: 'Remove app' }));
    expect(await screen.findByText(/First set up your own authenticator app in/)).toBeInTheDocument();
    expect(sent).toEqual([
      [
        'POST /api/organizations/org-1/members/usr-marco/reset-authenticator',
        { current_password: 'mine', code: '123456' }
      ]
    ]);
  });

  it.each([
    [409, 'no_active_owner', /no active owner can take them/],
    [403, 'owner_only', /Only an owner can remove an owner/],
    [403, undefined, /No changes were made. Your role doesn't allow it/],
    [404, undefined, /no longer on the network. The list now shows/]
  ])('gives the reason of a refusal %s %s', async (status, code, text) => {
    const user = userEvent.setup();
    answer = { status, body: { error: 'x', code } };
    show();
    await user.click(await remove('marco'));
    await user.click(await screen.findByRole('button', { name: 'Remove from the network' }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    // Nobody found: their row goes away, so the heading has the focus. Otherwise the button has it again.
    const target = status === 404 ? screen.getByRole('heading', { name: 'Network members' }) : await remove('marco');
    await waitFor(() => expect(target).toHaveFocus());
  });

  it('does not close the question about somebody else when a slow save ends', async () => {
    const user = userEvent.setup();
    people.push(person('luca', 'member'));
    let finish = () => {};
    wait = new Promise<void>((resolve) => (finish = resolve));
    show();
    const pick = async (name: string) => {
      screen.getByRole('combobox', { name: `Role of ${name}` }).focus();
      await user.keyboard('o');
      return screen.findByRole('dialog', { name: `Change the role of ${name}?` });
    };
    await remove('marco');
    await user.click(within(await pick('marco')).getByRole('button', { name: 'Change role' }));
    await user.keyboard('{Escape}');
    await pick('luca');
    finish();
    expect(await screen.findByText(/marco is now: Owner/)).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Change the role of luca?' })).toBeInTheDocument();
  });

  it('asks before it saves a role, however the role was picked, and gives focus back', async () => {
    const user = userEvent.setup();
    show();
    const list = await screen.findByRole('combobox', { name: 'Role of marco' });
    // On a closed list one letter picks a role.
    list.focus();
    await user.keyboard('o');
    const dialog = await screen.findByRole('dialog', { name: 'Change the role of marco?' });
    expect(dialog).toHaveTextContent('From User to Owner.');
    expect(sent).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(list).toHaveFocus());
    expect(sent).toEqual([]);

    await user.click(list);
    await user.click(await screen.findByRole('option', { name: 'Read-only' }));
    await user.click(await screen.findByRole('button', { name: 'Change role' }));
    await waitFor(() =>
      expect(sent).toEqual([['PUT /api/organizations/org-1/members/usr-marco', { role: 'auditor' }]])
    );
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Role of marco' })).toHaveFocus());
    expect(screen.queryByRole('combobox', { name: 'Role of sara' })).not.toBeInTheDocument();
  });

  it('offers an administrator no roles, no owner to remove, and never themselves or the platform administrator', async () => {
    people.push(person('luca', 'admin'));
    show('usr-luca', 'admin');
    expect(await remove('marco')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('lets a platform administrator take somebody off NeroID, and gives a password to who has none', async () => {
    const user = userEvent.setup();
    people = [
      person('sara', 'owner', { shared_sign_in: true, has_password: true }),
      person('marco', 'member', { shared_sign_in: true, has_password: false }),
      person('luca', 'member', { shared_sign_in: false, has_password: true })
    ];
    show('usr-root', 'admin', 'super-admin');
    expect(await screen.findAllByText('Signs in with NeroID')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Disconnect luca from NeroID' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Disconnect sara from NeroID' }));
    let dialog = await screen.findByRole('dialog', { name: 'Disconnect sara from NeroID?' });
    expect(within(dialog).queryByLabelText(/Password for sara/)).toBeNull();
    expect(within(dialog).getByText(/the earlier one usually returns/)).toBeInTheDocument();
    await expectNoAxeViolations(dialog);
    await user.type(within(dialog).getByLabelText(/Your NeroNet password/), 'mine');
    people = people.slice(1);
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect NeroID' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([['POST /api/shared-sign-in/people/usr-sara/disconnect', { current_password: 'mine' }]]);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Network members' })).toHaveFocus());

    sent = [];
    await user.click(await screen.findByRole('button', { name: 'Disconnect marco from NeroID' }));
    dialog = await screen.findByRole('dialog', { name: 'Disconnect marco from NeroID?' });
    expect(within(dialog).getByText(/They keep their current role/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/the earlier one usually returns/)).toBeNull();
    await user.type(within(dialog).getByLabelText(/Your NeroNet password/), 'mine');
    expect(within(dialog).getByRole('button', { name: 'Disconnect NeroID' })).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Password for marco/), 'long enough');
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect NeroID' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent).toEqual([
      ['PUT /api/users/usr-marco', { password: 'long enough', current_password: 'mine' }],
      ['POST /api/shared-sign-in/people/usr-marco/disconnect', { current_password: 'mine' }]
    ]);
  });

  it('leaves the role to NeroID, except for making somebody an owner or no longer one', async () => {
    const user = userEvent.setup();
    const shared = { shared_sign_in: true, role_from_provider: true };
    people = [
      person('sara', 'owner'),
      person('marco', 'auditor', shared),
      person('ada', 'owner', shared),
      person('luca', 'member')
    ];
    show();
    const roles = async (name: string) => {
      await user.click(await screen.findByRole('combobox', { name: `Role of ${name}` }));
      const names = (await screen.findAllByRole('option')).map((option) => option.textContent);
      await user.keyboard('{Escape}');
      return names;
    };
    expect(await roles('marco')).toEqual(['Owner', 'Read-only']);
    expect(await roles('ada')).toEqual(['Owner', 'User']);
    expect(await roles('luca')).toHaveLength(5);
    expect(screen.getAllByText('Set by NeroID')).toHaveLength(1);
  });

  it('shows who comes in with NeroID, but no way to disconnect them, to who is not a platform administrator', async () => {
    people = [person('marco', 'member', { shared_sign_in: true, has_password: true })];
    show();
    expect(await screen.findByText('Signs in with NeroID')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /from NeroID/ })).toBeNull();
  });

  it('names what they use as what stops, and what they prepared for somebody else as what goes on', async () => {
    const at = { organization_id: 'org-1', role: 'CLIENT_ONLY' };
    devices = [
      { ...at, id: 'a', name: 'Laptop prepared for marco', user_id: 'usr-sara', person_user_id: 'usr-marco' },
      { ...at, id: 'b', name: 'Phone of lia', user_id: 'usr-marco', person_user_id: 'usr-lia' }
    ];
    show();
    await userEvent.click(await screen.findByRole('button', { name: 'Block marco' }));
    const dialog = await screen.findByRole('dialog', { name: 'Block marco?' });
    expect(
      await within(dialog).findByText('This device stops until you approve it: Laptop prepared for marco.')
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/stays on and passes to an owner.*: Phone of lia\./)).toBeInTheDocument();
  });
});
