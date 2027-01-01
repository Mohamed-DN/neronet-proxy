import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { SharedConnectionCard } from './SharedConnectionCard';

const ISSUER = 'https://iam.example.org/oauth2/openid/neronet';
const KEY = { kid: 'k1', thumbprint: 'aaaa-old-print' };
const ON = {
  configured: true,
  enabled: true,
  organization_id: 'org-a',
  issuer_url: ISSUER,
  client_id: 'neronet',
  redirect_uri: 'https://vpn.example.org/oidc/callback',
  groups: {},
  linked_use_password: false,
  keys: [KEY],
  trouble: null,
  trouble_since: null,
  people: 3,
  people_without_password: 0
};

let connection: Record<string, unknown>;
let shared: boolean;
let refusal: { status: number; code: string } | null;
let look: { status: number; body: unknown };
let sent: Array<[string, Record<string, unknown>]>;

beforeEach(() => {
  connection = { configured: false };
  shared = false;
  refusal = null;
  look = { status: 200, body: { keys: [{ kid: 'k2', thumbprint: 'bbbb-new-print' }], groups: {} } };
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).replace(/^.*\/api/, '');
      const method = init?.method ?? 'GET';
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
      if (method !== 'GET') sent.push([`${method} ${path}`, JSON.parse(String(init?.body))]);
      if (path === '/shared-sign-in/account') return json({ this_session_is_shared: shared });
      if (path.startsWith('/organizations/')) return json({ organization: { id: 'org-a', name: 'Home' } });
      if (path.endsWith('/look')) return json(look.body, look.status);
      if (method !== 'GET' && refusal) return json({ error: 'x', code: refusal.code }, refusal.status);
      if (method !== 'GET') connection = method === 'DELETE' ? { configured: false } : ON;
      return json(connection);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const show = () =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <SharedConnectionCard orgId="org-a" />
    </QueryClientProvider>
  );
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const password = (value = 'mine') => userEvent.type(screen.getByLabelText(/Your NeroNet password/), value);

describe('the connection with NeroID', () => {
  it('trusts nothing before its key was shown and compared', async () => {
    show();
    await press('Connect NeroID');
    const dialog = screen.getByRole('dialog', { name: 'Connect NeroID' });
    expect(within(dialog).queryByLabelText(/^Secret/)).toBeNull();
    await userEvent.type(within(dialog).getByLabelText(/NeroID address for NeroNet/), `${ISSUER}{Enter}`);
    expect(await within(dialog).findByText('bbbb-new-print')).toBeInTheDocument();
    await expectNoAxeViolations(dialog);
    await userEvent.type(within(dialog).getByLabelText(/^Secret/), 's3cret');
    await password();
    const go = within(dialog).getByRole('button', { name: 'Turn on sign-in with NeroID' });
    expect(go).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: /I compared it/ }));
    await userEvent.click(go);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([
      ['POST /shared-sign-in/connection/look', { issuer_url: ISSUER }],
      [
        'PUT /shared-sign-in/connection',
        {
          issuer_url: ISSUER,
          client_id: 'neronet',
          client_secret: 's3cret',
          redirect_uri: `${window.location.origin}/oidc/callback`,
          organization_id: 'org-a',
          keys: ['bbbb-new-print'],
          linked_use_password: false,
          current_password: 'mine'
        }
      ]
    ]);
    expect(await screen.findByText('On')).toBeInTheDocument();
  });

  it('keeps in sight what a block in NeroID leaves open, while it is online', async () => {
    connection = ON;
    const { unmount } = show();
    expect(await screen.findByText(/Blocking a user in NeroID doesn't stop their devices/)).toBeVisible();
    expect(screen.getByText(/for the first time becomes a member/)).toBeVisible();
    unmount();
    connection = { ...ON, enabled: false };
    show();
    expect(await screen.findByText(ISSUER)).toBeVisible();
    expect(screen.queryByText(/Blocking a user in NeroID doesn't stop their devices/)).toBeNull();
  });

  it('has to be compared again when another address is written', async () => {
    show();
    await press('Connect NeroID');
    await userEvent.type(screen.getByLabelText(/NeroID address for NeroNet/), `${ISSUER}{Enter}`);
    await userEvent.click(await screen.findByRole('checkbox', { name: /I compared it/ }));
    await userEvent.type(screen.getByLabelText(/NeroID address for NeroNet/), '2');
    expect(screen.queryByText('bbbb-new-print')).toBeNull();
    await press('Read the key');
    expect(await screen.findByRole('checkbox', { name: /I compared it/ })).not.toBeChecked();
  });

  it('tells of a new key and accepts only the one that was shown', async () => {
    connection = { ...ON, trouble: 'new_key', trouble_since: '2026-12-24T10:00:00Z' };
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('NeroID has signed with an unknown key since');
    await press('Check the key');
    await userEvent.click(await screen.findByRole('checkbox', { name: /I compared it/ }));
    await password();
    refusal = { status: 409, code: 'keys_changed' };
    await press('Accept this key');
    expect(await screen.findByText(/changed while you were comparing/)).toBeInTheDocument();
    expect(screen.queryByText('bbbb-new-print')).toBeNull();
    refusal = null;
    await press('Read the key');
    await userEvent.click(await screen.findByRole('checkbox', { name: /I compared it/ }));
    await press('Accept this key');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.at(-1)).toEqual([
      'POST /shared-sign-in/connection/keys',
      { keys: ['bbbb-new-print'], current_password: 'mine' }
    ]);
  });

  it('is not removed over people who would be shut out until that is said', async () => {
    connection = { ...ON, people_without_password: 2 };
    show();
    await press('Remove connection');
    await password();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: /2 users without a password/ }));
    await press('Remove');
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toEqual(['DELETE /shared-sign-in/connection', { leave_people: true, current_password: 'mine' }]);
    // Its button went with the connection.
    expect(await screen.findByRole('button', { name: 'Connect NeroID' })).toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });

  it('is turned off with one field, and a wrong password is said at the password', async () => {
    connection = ON;
    refusal = { status: 400, code: 'own_password_wrong' };
    show();
    await press('Turn off');
    await password('not-mine');
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByText('Incorrect password. Try again.')).toBeInTheDocument();
    expect(sent).toEqual([['PATCH /shared-sign-in/connection', { enabled: false, current_password: 'not-mine' }]]);
  });

  it('cannot be changed by somebody who came in through it', async () => {
    connection = ON;
    shared = true;
    show();
    expect(await screen.findByText(/out, then sign in with your NeroNet password/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turn off' })).toBeNull();
  });
});
