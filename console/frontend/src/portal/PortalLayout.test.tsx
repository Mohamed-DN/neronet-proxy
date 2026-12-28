import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reportServerAnswered, reportTransportFailure, resetConnectionState } from '../services/connection';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import PortalLayout from './PortalLayout';

const drop = vi.hoisted(() => ({ data: { enabled: true, available: true } }));
vi.mock('../drop/config', async (original) => ({
  ...(await original<typeof import('../drop/config')>()),
  useDropConfig: () => drop
}));

const auth = vi.hoisted(() => ({ user: null as unknown, logout: vi.fn(async () => undefined) }));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, role: null, isAuthenticated: true, logout: auth.logout })
}));

const MEMBER = { id: 'u1', username: 'anna', role: 'user', org_role: 'member' };
const ADMIN = { id: 'u2', username: 'root', role: 'user', org_role: 'admin' };

function renderLayout(path = '/me', theme: 'light' | 'dark' = 'light') {
  return renderUI(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<PortalLayout />}>
          <Route path="/me" element={<h1>My devices page</h1>} />
          <Route path="/me/add" element={<h1>Add page</h1>} />
          <Route path="/drop" element={<h1>Send page</h1>} />
        </Route>
        <Route path="/login" element={<h1>Login page</h1>} />
      </Routes>
    </MemoryRouter>,
    { theme }
  );
}

afterEach(() => {
  auth.logout.mockClear();
  resetConnectionState();
});

describe('PortalLayout', () => {
  it('says that the server does not answer, until it does', () => {
    auth.user = MEMBER;
    renderLayout();
    expect(screen.queryByText("The server isn't responding")).toBeNull();

    act(() => reportTransportFailure('timeout'));
    expect(screen.getByText("The server isn't responding")).toBeInTheDocument();

    act(() => reportServerAnswered(200));
    expect(screen.queryByText("The server isn't responding")).toBeNull();
  });

  it('makes the wordmark a link home and offers the two places a member can go', () => {
    auth.user = MEMBER;
    renderLayout('/drop');

    expect(screen.getByRole('link', { name: 'NeroNet, my devices' })).toHaveAttribute('href', '/me');
    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(within(nav).getByRole('link', { name: 'My devices' })).toHaveAttribute('href', '/me');
    expect(within(nav).getByRole('link', { name: 'File transfer' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'My devices' })).not.toHaveAttribute('aria-current');
  });

  it('keeps the page for files out of the places where nothing carries them, and in the footer', () => {
    auth.user = MEMBER;
    drop.data.available = false;
    renderLayout('/me');
    drop.data.available = true;
    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(within(nav).queryByRole('link', { name: 'File transfer' })).toBeNull();
    expect(screen.getByRole('link', { name: 'File transfer' })).toHaveAttribute('href', '/drop');
  });

  it('keeps "My devices" marked on the add page, which is part of it', () => {
    auth.user = MEMBER;
    renderLayout('/me/add');

    expect(screen.getByRole('link', { name: 'My devices' })).toHaveAttribute('aria-current', 'page');
  });

  it('links to what the server keeps, for a member too', () => {
    auth.user = MEMBER;
    renderLayout('/me');
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/me/privacy');
  });

  it('keeps language and theme in the account menu', async () => {
    auth.user = MEMBER;
    renderLayout();
    const user = userEvent.setup();

    await user.click(screen.getByRole('button', { name: 'Account: anna' }));

    expect(screen.getByRole('group', { name: 'Language' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Theme' })).toBeInTheDocument();
  });

  it('shows the console and the sign-out on the page, without opening a menu', async () => {
    auth.user = ADMIN;
    renderLayout();

    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(within(nav).getByRole('link', { name: 'Admin console' })).toHaveAttribute('href', '/overview');
    await userEvent.click(within(nav).getByRole('button', { name: 'Sign out' }));
    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Login page')).toBeInTheDocument();
  });

  it('shows a member the sign-out and no way to a console they do not have', () => {
    auth.user = MEMBER;
    renderLayout();

    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(within(nav).getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: 'Admin console' })).toBeNull();
  });

  it('is accessible in both themes, with the menu open', async () => {
    auth.user = ADMIN;
    for (const theme of ['light', 'dark'] as const) {
      const view = renderLayout('/me', theme);
      await userEvent.click(screen.getByRole('button', { name: 'Account: root' }));
      await expectNoAxeViolations(view.container, theme);
      view.unmount();
    }
  });
});
