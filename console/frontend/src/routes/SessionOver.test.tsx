import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, useAuth } from '../context/AuthContext';
import { apiGet } from '../services/apiClient';
import { clearSession } from '../services/authToken';
import { renderUI } from '../test/harness';
import { testRouter } from '../test/router';
import LoginRoute from './LoginRoute';
import { LOGIN_PATH, ROUTES } from './paths';
import { RequireAuth } from './RequireAuth';

// A session that ends by itself is said on the sign-in page, and the page that was asked for comes back.

const USER = { id: 'u1', username: 'anna', role: 'admin' };
const LINE = 'Session expired. Sign in again.';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Whether the server still knows the session. */
let alive: boolean;

function Nodes() {
  const { logout } = useAuth();
  return (
    <>
      <h1>Devices</h1>
      <button type="button" onClick={() => void apiGet('/nodes').catch(() => undefined)}>
        reload
      </button>
      <button type="button" onClick={() => void logout()}>
        leave
      </button>
    </>
  );
}

function open(path: string) {
  const router = testRouter(
    [
      { path: LOGIN_PATH, element: <LoginRoute /> },
      { element: <RequireAuth />, children: [{ path: ROUTES.nodes, element: <Nodes /> }] }
    ],
    path
  );
  const view = renderUI(router.element((routed) => <AuthProvider>{routed}</AuthProvider>));
  return { router, ...view };
}

async function signIn() {
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('Username or e-mail'), 'anna');
  await user.type(screen.getByLabelText('Password'), 'pw');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  return user;
}

beforeEach(() => {
  localStorage.clear();
  alive = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/login') {
        alive = true;
        return json({ token: 't', user: USER });
      }
      if (url === '/api/auth/logout') return json({});
      if (!alive) return json({ error: 'Token has expired' }, 401);
      if (url === '/api/auth/refresh') return json({ token: 't' });
      if (url === '/api/auth/me') return json({ user: USER });
      return json([]);
    }) as unknown as typeof fetch
  );
});

afterEach(() => {
  clearSession();
  vi.unstubAllGlobals();
});

describe('a session that is over', () => {
  it('says nothing to somebody who never signed in here', async () => {
    open(ROUTES.nodes);
    await screen.findByLabelText('Password');
    expect(screen.queryByText(LINE)).not.toBeInTheDocument();
  });

  it('says so when it ends under an open page, and goes back there after the sign-in', async () => {
    const { router } = open(`${ROUTES.nodes}?q=phone`);
    const user = await signIn();
    await screen.findByRole('heading', { name: 'Devices' });

    alive = false;
    await user.click(screen.getByRole('button', { name: 'reload' }));
    expect(await screen.findByText(LINE)).toBeInTheDocument();

    await signIn();
    expect(await screen.findByRole('heading', { name: 'Devices' })).toBeInTheDocument();
    expect(router.location.search).toBe('?q=phone');
  });

  it('says so too when the page is opened again later', async () => {
    const first = open(ROUTES.nodes);
    await signIn();
    await screen.findByRole('heading', { name: 'Devices' });
    first.unmount();
    clearSession();
    alive = false;
    open(ROUTES.nodes);
    expect(await screen.findByText(LINE)).toBeInTheDocument();
  });

  it('says nothing after the person signed out', async () => {
    open(ROUTES.nodes);
    const user = await signIn();
    await user.click(await screen.findByRole('button', { name: 'leave' }));
    await screen.findByLabelText('Password');
    await waitFor(() => expect(screen.queryByText(LINE)).not.toBeInTheDocument());
  });
});
