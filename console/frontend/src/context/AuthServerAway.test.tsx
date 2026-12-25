import { act, screen } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import '../i18n';
import LoginRoute from '../routes/LoginRoute';
import { RequireAuth } from '../routes/RequireAuth';
import { LOGIN_PATH } from '../routes/paths';
import { resetBrowserContextForTests } from '../services/browserContext';
import { clearSession } from '../services/authToken';
import { resetConnectionState } from '../services/connection';
import { renderUI } from '../test/harness';
import { AuthProvider, useAuth } from './AuthContext';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const user = { id: 'u1', username: 'anna', role: 'member' };

/** What the server does now: answers, answers with a status, or is not there. */
let server: number | 'gone';
/** When each renewal was asked. */
let asked: number[];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  clearSession();
  resetConnectionState();
  server = 200;
  asked = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/refresh') asked.push(Date.now());
      if (server === 'gone') throw new TypeError('Failed to fetch');
      if (server !== 200) return json({ error: 'no' }, server);
      if (url === '/api/auth/refresh') return json({ token: 'fresh' });
      if (url === '/api/auth/me') return json({ user });
      return json({ error: 'unexpected ' + url }, 404);
    })
  );
});
afterEach(() => {
  clearSession();
  resetBrowserContextForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function Probe() {
  const { refreshUser, user: who } = useAuth();
  return (
    <>
      <h1>Protected page of {who?.username}</h1>
      <button onClick={() => void refreshUser().catch(() => undefined)}>again</button>
    </>
  );
}

function open(at = '/drop') {
  const router = createMemoryRouter(
    [
      { path: LOGIN_PATH, element: <LoginRoute /> },
      { element: <RequireAuth />, children: [{ path: '/drop', element: <Probe /> }] }
    ],
    { initialEntries: [at] }
  );
  renderUI(
    <AuthProvider>
      <RouterProvider router={router} />
    </AuthProvider>
  );
  return router;
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe('a reload while the server is away', () => {
  it.each(['gone', 500, 502, 503, 429] as const)('%s: waits, asks again, and lets the person in', async (away) => {
    server = away;
    const router = open();
    await pass(100);
    expect(screen.getByRole('heading', { name: 'Cannot reach the server' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    expect(screen.queryByText(/Protected page/)).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/drop');
    server = 200;
    await pass(2000);
    expect(screen.getByRole('heading', { name: 'Protected page of anna' })).toBeInTheDocument();
  });

  it('pauses 1, 2, 4, 8 and then 15 seconds between attempts', async () => {
    server = 503;
    open();
    await pass(61_000);
    const pauses = asked.slice(1).map((at, i) => Math.round((at - asked[i]!) / 1000));
    expect(pauses).toEqual([1, 2, 4, 8, 15, 15, 15]);
  });

  it('shows no sign-in form on the sign-in address either', async () => {
    server = 'gone';
    open(LOGIN_PATH);
    await pass(100);
    expect(screen.getByRole('heading', { name: 'Cannot reach the server' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
  });

  it.each([401, 403])('a refusal (%s) still ends the session', async (status) => {
    server = 503;
    const router = open();
    await pass(100);
    server = status;
    await pass(2000);
    expect(router.state.location.pathname).toBe(LOGIN_PATH);
  });
});

describe('reading the account again', () => {
  it.each(['gone', 500, 503, 429] as const)('%s keeps the person signed in', async (away) => {
    open();
    await pass(100);
    server = away;
    await act(async () => screen.getByRole('button', { name: 'again' }).click());
    await pass(100);
    expect(screen.getByRole('heading', { name: 'Protected page of anna' })).toBeInTheDocument();
  });

  it('a 403 ends the session', async () => {
    const router = open();
    await pass(100);
    server = 403;
    await act(async () => screen.getByRole('button', { name: 'again' }).click());
    await pass(100);
    expect(router.state.location.pathname).toBe(LOGIN_PATH);
  });
});
