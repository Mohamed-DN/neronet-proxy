import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import MyAccessCard from './MyAccessCard';

const auth = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  refreshUser: vi.fn(async () => undefined),
  logout: vi.fn(async () => undefined)
}));
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));

const ENROLMENT = { secret: 'ABC234', qrDataUrl: 'data:,', otpauthUri: '', recoveryCodes: ['one-1', 'two-2'] };
let answers: Array<{ status: number; body: unknown }>;
let hasPassword: boolean;
let passkeys: unknown[];
let sent: Array<[string, unknown]>;

beforeEach(() => {
  auth.user = { id: 'usr-1', username: 'anna', role: 'user', totp_enabled: true };
  auth.refreshUser.mockClear();
  auth.logout.mockClear();
  answers = [];
  hasPassword = true;
  passkeys = [];
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (/\/passkeys/.test(url)) return json({ passkeys, code_needed: false, not_now: null });
      if (!init?.method || init.method === 'GET') return json({ available: false, has_password: hasPassword });
      sent.push([String(url).replace(/^.*\/api/, ''), JSON.parse(String(init.body ?? 'null'))]);
      const next = answers.shift() ?? { status: 200, body: {} };
      return json(next.body, next.status);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const show = () =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MyAccessCard />
    </QueryClientProvider>
  );
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const refused = { status: 400, body: { error: 'no', code: 'second_factor_invalid' } };

describe('one’s own access', () => {
  it('replaces the code app after a lost phone, and counts it only once the new one was typed', async () => {
    const { container } = show();
    await press('Change device');
    await press('I no longer have the phone');
    await userEvent.type(screen.getByLabelText(/Your password/, { selector: 'input, textarea, select' }), 'mine');
    await userEvent.type(screen.getByLabelText(/Recovery code/, { selector: 'input, textarea, select' }), ' old-1 ');
    answers = [refused, { status: 200, body: ENROLMENT }];
    await press('Continue');
    expect(await screen.findByText(/This recovery code isn't right, or was already used/)).toBeInTheDocument();
    await press('Continue');
    expect(await screen.findByText('two-2')).toBeInTheDocument();
    expect(sent[1]).toEqual(['/auth/mfa/setup', { current_password: 'mine', recovery_code: 'old-1' }]);
    await expectNoAxeViolations(container);

    await userEvent.type(
      screen.getByLabelText(/Code from the new app/, { selector: 'input, textarea, select' }),
      '123 456'
    );
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox'));
    answers = [refused, { status: 200, body: { token: 't2', user: { id: 'usr-1', role: 'user' } } }];
    await press('Confirm');
    expect(await screen.findByText(/That code isn't right/)).toBeInTheDocument();
    expect(auth.refreshUser).not.toHaveBeenCalled();
    await press('Confirm');
    expect(await screen.findByText(/The authenticator app is set up/)).toBeInTheDocument();
    expect(sent[3]).toEqual(['/auth/mfa/verify', { code: '123456' }]);
    expect(auth.refreshUser).toHaveBeenCalledTimes(1);
  });

  it('asks for the password, and for a code of the old app while there is one', async () => {
    const { unmount } = show();
    await press('Change device');
    await userEvent.type(screen.getByLabelText(/Your password/, { selector: 'input, textarea, select' }), 'mine');
    await userEvent.type(
      screen.getByLabelText(/Current verification code/, { selector: 'input, textarea, select' }),
      '654321'
    );
    answers = [{ status: 200, body: ENROLMENT }];
    await press('Continue');
    expect(await screen.findByText('two-2')).toBeInTheDocument();
    expect(sent).toEqual([['/auth/mfa/setup', { current_password: 'mine', current_code: '654321' }]]);
    unmount();

    auth.user = { ...auth.user, totp_enabled: false };
    show();
    await press('Set up');
    await userEvent.type(screen.getByLabelText(/Your password/, { selector: 'input, textarea, select' }), 'mine');
    answers = [{ status: 400, body: { error: 'no', code: 'own_password_wrong' } }];
    await press('Continue');
    expect(sent[1]).toEqual(['/auth/mfa/setup', { current_password: 'mine' }]);
    expect(await screen.findByText('Your own password is not right.')).toBeInTheDocument();
    expect(screen.queryByText(/No changes were made/)).not.toBeInTheDocument();
  });

  it('changes the password, but offers it to nobody who has none', async () => {
    const { unmount } = show();
    await press('Change password');
    expect(screen.getByLabelText(/New password/, { selector: 'input, textarea, select' })).toBeInTheDocument();
    unmount();
    hasPassword = false;
    show();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Change password' })).not.toBeInTheDocument());
  });

  it('shows the passkeys that stay after a new password, and says that they stay after leaving every place', async () => {
    passkeys = [{ id: 'pk', name: 'Phone', host: 'localhost', created_at: '2026-01-02T10:00:00Z', last_used_at: null }];
    show();
    await press('Change password');
    const type = (label: RegExp, text: string) =>
      userEvent.type(screen.getByLabelText(label, { selector: 'input, textarea, select' }), text);
    await type(/Your current password/, 'mine');
    await type(/New password/, 'a-new-password');
    expect(screen.queryByText(/still work for your account/)).not.toBeInTheDocument();
    await press('Change my password');
    expect(await screen.findByText(/still work for your account/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove: Phone' })).toBeInTheDocument();
    await press('Sign out of all sessions');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Your password and passkeys still work.');
  });

  it('leaves every place, this one too, after asking', async () => {
    show();
    await press('Sign out of all sessions');
    expect(sent).toEqual([]);
    const dialog = await screen.findByRole('dialog', { name: 'Sign out of all sessions?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Sign out of all sessions' }));
    await waitFor(() => expect(auth.logout).toHaveBeenCalledTimes(1));
    expect(sent).toEqual([['/users/usr-1/revoke-sessions', null]]);
  });
});
