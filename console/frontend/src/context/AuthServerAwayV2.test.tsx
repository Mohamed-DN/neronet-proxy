import { act, screen } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../i18n';
import { RequireAuth } from '../routes/RequireAuth';
import { LOGIN_PATH } from '../routes/paths';
import { renderUI } from '../test/harness';
import { AuthProvider } from './AuthContext';

vi.hoisted(() => {
  vi.stubEnv('VITE_BROWSER_PROTOCOL', '2');
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('browser-v2: a reload while the server is away', () => {
  it('waits through every step of the renewal and then lets the person in', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Which call fails: none of them may be read as "signed out".
    let broken = '/api/auth/browser/context';
    let how: number | 'gone' = 'gone';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === broken) {
          if (how === 'gone') throw new TypeError('Failed to fetch');
          return json({ error: 'no' }, how);
        }
        if (url === '/api/auth/browser/context')
          return json({ context_id: 'ctx', latest_intent: '1', selected: { sid: 's', issuance_id: 'S1' } });
        if (url === '/api/auth/browser/intent') return json({ state: 'registered' });
        if (url === '/api/auth/refresh') return json({ selected: { sid: 's', issuance_id: 'S2' } });
        return json({ user: { id: 'u1', username: 'anna', role: 'member' } });
      })
    );
    const router = createMemoryRouter(
      [
        { path: LOGIN_PATH, element: <h1>Sign-in form</h1> },
        { element: <RequireAuth />, children: [{ path: '/drop', element: <h1>Protected page</h1> }] }
      ],
      { initialEntries: ['/drop'] }
    );
    renderUI(
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    );
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const waiting = async () => {
      await pass(16_000);
      expect(screen.getByRole('heading', { name: 'Cannot reach the server' })).toBeInTheDocument();
      expect(router.state.location.pathname).toBe('/drop');
    };
    await waiting();
    how = 503;
    await waiting();
    broken = '/api/auth/browser/intent';
    how = 429;
    await waiting();
    broken = '/api/auth/refresh';
    how = 502;
    await waiting();
    broken = '/api/auth/me';
    how = 500;
    await waiting();
    broken = '';
    await pass(16_000);
    expect(screen.getByRole('heading', { name: 'Protected page' })).toBeInTheDocument();
  });
});
