import { QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../i18n';
import { createQueryClient } from '../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import PasswordNote from './PasswordNote';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown>, refreshUser: vi.fn(async () => undefined) }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));

let answer: { status: number; body: unknown };
let sent: Array<[string, unknown]>;

beforeEach(() => {
  auth.user = { id: 'usr-1', username: 'anna', password_set_by_other_at: '2026-12-23T10:00:00Z' };
  auth.refreshUser.mockClear();
  answer = { status: 200, body: { user: {} } };
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      sent.push([`${init?.method} ${String(url).replace(/^.*\/api/, '')}`, JSON.parse(String(init?.body))]);
      return new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'content-type': 'application/json' }
      });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const open = (settings = false) =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <main id="main-content" tabIndex={-1}>
        <PasswordNote settings={settings} />
      </main>
    </QueryClientProvider>
  );

async function fill(chosen = 'only-mine-1') {
  await userEvent.type(screen.getByLabelText(/Your current password/), 'given-to-me');
  await userEvent.type(screen.getByLabelText(/New password/), chosen);
}
const save = () => screen.getByRole('button', { name: 'Change my password' });

describe('the note about a password somebody else chose', () => {
  it('says so and lets the person choose their own', async () => {
    const { container } = open();
    expect(screen.getByRole('heading', { name: 'Somebody else chose your password' })).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await fill('short');
    expect(save()).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/New password/), '-no-more');
    await userEvent.click(save());
    expect(sent).toEqual([['PUT /users/usr-1', { password: 'short-no-more', current_password: 'given-to-me' }]]);
    expect(auth.refreshUser).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('says the password is changed when reading the account again fails', async () => {
    auth.refreshUser.mockRejectedValueOnce(new Error('HTTP error 503'));
    open();
    await fill();
    await userEvent.click(save());
    expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Somebody else chose your password' })).not.toBeInTheDocument();
  });

  it('says what went wrong', async () => {
    open();
    await fill();
    answer = { status: 400, body: { error: 'no', code: 'own_password_wrong' } };
    await userEvent.click(save());
    expect(await screen.findByText('Your own password is not right.')).toBeInTheDocument();
    expect(screen.queryByText(/was not changed/)).not.toBeInTheDocument();
    answer = { status: 400, body: { error: 'same', code: 'password_unchanged' } };
    await userEvent.click(save());
    expect(await screen.findByText(/This is the current one/)).toBeInTheDocument();
    answer = { status: 400, body: { error: 'too long' } };
    await userEvent.click(save());
    expect(await screen.findByText(/was not changed/)).toBeInTheDocument();
    expect(auth.refreshUser).not.toHaveBeenCalled();
  });

  it('is not there when the password is their own', () => {
    auth.user = { id: 'usr-1', username: 'anna', password_set_by_other_at: null };
    open();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });

  it('is a card in Settings then, and only one of the two is there', async () => {
    const { unmount } = open(true);
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    unmount();
    auth.user = { id: 'usr-1', username: 'anna', password_set_by_other_at: null };
    open(true);
    expect(screen.getByRole('heading', { name: 'Your password' })).toBeInTheDocument();
    await fill();
    await userEvent.click(save());
    expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
    expect(auth.refreshUser).not.toHaveBeenCalled();
  });
});
