import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { matchRoutes, type RouteObject } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider } from '../context/AuthContext';
import { clearSession, storeSession } from '../services/authToken';
import { resetConnectionState } from '../services/connection';
import { createQueryClient } from '../services/queries';
import { renderUI } from '../test/harness';
import { testRouter } from '../test/router';
import { PageFrame, resetPageFocusHistory } from './PageFrame';
import { RequireAuth } from './RequireAuth';
import { RootLayout } from './RootLayout';
import { RouteError } from './RouteError';
import { LOGIN_PATH, ROUTES, nodePath, safeNextPath } from './paths';
import { routes } from './router';
import { ShellProvider } from './shell';
import i18n from '../i18n';

/* Labels come from the same translations the page renders, so a copy change does not break these tests. */
const label = (key: string) => i18n.t(key, { ns: 'chrome' });

/**
 * The shell, driven through the router.
 *
 * Route matching is asserted against the real route table, because that is the
 * object the router resolves a URL with. The behaviour that needs a rendered
 * tree - error containment, focus after navigation, the sign-in redirect - is
 * driven through the same layout, gate and boundary components the product
 * uses, with stub pages in place of the fourteen real ones: a page that draws
 * WebGL or a chart tests itself in its own work package, and would only make
 * this one slow and flaky.
 */

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function stubEnvironment() {
  // The console refuses to draw below 1024px and says so instead. jsdom has no
  // layout, and the shared matchMedia stub answers false to everything, so
  // without this every test below asserts against the narrow-window notice.
  vi.stubGlobal('matchMedia', ((query: string) => ({
    matches: query.includes('min-width'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia);

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/me') return jsonResponse({ user: { id: 'u1', username: 'admin', role: 'super-admin' } });
      if (url === '/api/nodes') return jsonResponse({ nodes: [] });
      if (url === '/api/features') return jsonResponse({ cloud_pc: false });
      if (url === '/api/stats/overview') return jsonResponse({ active_nodes: 0, total_nodes: 0 });
      if (url === '/api/auth/login') {
        return jsonResponse({ token: 'tok', user: { id: 'u1', username: 'admin', role: 'super-admin' } });
      }
      return jsonResponse({});
    }) as unknown as typeof fetch
  );
  // jsdom will happily try to open a socket to a server that is not there and
  // report it asynchronously after the test has finished.
  vi.stubGlobal(
    'WebSocket',
    class {
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      close() {}
    } as unknown as typeof WebSocket
  );
}

function Page({ titleKey }: { titleKey: string }) {
  const title = label(titleKey);
  return (
    <PageFrame>
      <h1>{title}</h1>
      <p>body of {title}</p>
    </PageFrame>
  );
}

function Exploding(): never {
  throw new Error('this page throws while rendering');
}

const testRoutes: RouteObject[] = [
  { path: LOGIN_PATH, element: <LoginStub /> },
  {
    element: <RequireAuth />,
    children: [
      {
        element: (
          <ShellProvider>
            <RootLayout />
          </ShellProvider>
        ),
        children: [
          {
            path: ROUTES.overview,
            element: <Page titleKey="nav.items.overview" />,
            handle: { titleKey: 'nav.items.overview' }
          },
          {
            path: ROUTES.nodes,
            element: <Page titleKey="nav.items.nodes" />,
            handle: { titleKey: 'nav.items.nodes' }
          },
          {
            path: `${ROUTES.nodes}/:id`,
            element: <Page titleKey="nav.items.nodes" />,
            handle: { titleKey: 'nav.items.nodes' }
          },
          {
            path: ROUTES.audit,
            element: <Exploding />,
            errorElement: <RouteError />,
            handle: { titleKey: 'nav.items.audit' }
          }
        ]
      }
    ]
  }
];

function LoginStub() {
  return <h1>Sign in</h1>;
}

function renderAt(initialEntries: string[]) {
  const router = testRouter(testRoutes, initialEntries[0]!);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, refetchInterval: false } });
  const result = renderUI(
    <QueryClientProvider client={client}>
      {router.element((routed) => (
        <AuthProvider>{routed}</AuthProvider>
      ))}
    </QueryClientProvider>
  );
  return { router, ...result };
}

describe('the route table', () => {
  it('resolves every page in the navigation by its own URL', () => {
    for (const [id, path] of Object.entries(ROUTES)) {
      const matches = matchRoutes(routes, path);
      expect(matches, `no route matched ${path} (${id})`).not.toBeNull();
      const leaf = matches?.[matches.length - 1];
      expect(leaf?.route.path, `${path} matched the catch-all instead of its own route`).toBe(path);
    }
  });

  it('resolves a node deep link and exposes the identifier', () => {
    const matches = matchRoutes(routes, nodePath('svrn-node-abc'));
    const leaf = matches?.[matches.length - 1];
    expect(leaf?.route.path).toBe(`${ROUTES.nodes}/:id`);
    expect(leaf?.params.id).toBe('svrn-node-abc');
  });

  it('sends an unknown address to the not-found route, inside the layout', () => {
    const matches = matchRoutes(routes, '/no-such-page');
    const leaf = matches?.[matches.length - 1];
    expect(leaf?.route.path).toBe('*');
    // Still nested under the layout route, so the navigation stays on screen.
    expect(matches!.length).toBeGreaterThan(2);
  });

  it('gives every page its own error boundary and a title', () => {
    const pages = matchRoutes(routes, ROUTES.overview);
    const leaf = pages?.[pages.length - 1]?.route;
    expect(leaf?.errorElement).toBeDefined();
    expect((leaf?.handle as { titleKey?: string } | undefined)?.titleKey).toBe('nav.items.overview');
  });

  it('refuses a next path that would leave this origin', () => {
    expect(safeNextPath('//evil.example/path')).toBe(ROUTES.overview);
    expect(safeNextPath('https://evil.example')).toBe(ROUTES.overview);
    expect(safeNextPath(null)).toBe(ROUTES.overview);
    expect(safeNextPath(LOGIN_PATH)).toBe(ROUTES.overview);
    expect(safeNextPath('/nodes/abc')).toBe('/nodes/abc');
  });
});

describe('the shell', () => {
  beforeEach(() => {
    localStorage.clear();
    resetConnectionState();
    resetPageFocusHistory();
    stubEnvironment();
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('sends an unauthenticated operator to sign in, keeping the address they asked for', async () => {
    const { router } = renderAt([nodePath('svrn-node-abc')]);

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(router.location.pathname).toBe(LOGIN_PATH);
    expect(router.location.search).toBe(`?next=${encodeURIComponent('/nodes/svrn-node-abc')}`);
  });

  it('renders the page a deep link asks for, with the navigation above it', async () => {
    storeSession({ token: 'tok' });
    renderAt([ROUTES.nodes]);

    expect(await screen.findByRole('heading', { name: label('nav.items.nodes') })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: label('nav.home') })).toHaveAttribute('href', ROUTES.overview);
  });

  it('sets the document title from the route', async () => {
    storeSession({ token: 'tok' });
    renderAt([ROUTES.overview]);

    await screen.findByRole('heading', { name: label('nav.items.overview') });
    await waitFor(() => expect(document.title).toBe(`${label('nav.items.overview')} · NeroNet`));
  });

  it('leaves focus at the top of the document on the first page, where the skip link is', async () => {
    storeSession({ token: 'tok' });
    renderAt([ROUTES.overview]);
    const heading = await screen.findByRole('heading', { name: label('nav.items.overview') });

    // Moving focus into the content on load would put the whole top bar behind
    // the operator, with no skip link ahead of them to get back to it.
    await waitFor(() => expect(document.title).toBe(`${label('nav.items.overview')} · NeroNet`));
    expect(heading).not.toHaveFocus();
  });

  it('is navigable from the keyboard and moves focus to the heading of the page it lands on', async () => {
    storeSession({ token: 'tok' });
    const { router } = renderAt([ROUTES.overview]);
    await screen.findByRole('heading', { name: label('nav.items.overview') });

    // The pages of the group are stops in the band: Tab from one to the next, Enter follows it.
    const stops = screen.getByRole('navigation', { name: label('nav.stops') });
    within(stops)
      .getByRole('link', { name: label('nav.items.topology') })
      .focus();
    await userEvent.tab();
    expect(within(stops).getByRole('link', { name: new RegExp(label('nav.items.nodes')) })).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    const heading = await screen.findByRole('heading', { name: label('nav.items.nodes') });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(router.location.pathname).toBe(ROUTES.nodes);
  });

  it('follows the browser back button rather than leaving the console', async () => {
    storeSession({ token: 'tok' });
    const { router } = renderAt([ROUTES.overview]);
    await screen.findByRole('heading', { name: label('nav.items.overview') });

    await userEvent.click(await screen.findByRole('link', { name: new RegExp(label('nav.items.nodes')) }));
    await screen.findByRole('heading', { name: label('nav.items.nodes') });

    router.back();

    expect(await screen.findByRole('heading', { name: label('nav.items.overview') })).toBeInTheDocument();
    expect(router.location.pathname).toBe(ROUTES.overview);
  });

  it('contains a page that throws, leaving the navigation usable', async () => {
    storeSession({ token: 'tok' });
    // The boundary reports the failure; the assertion is on what the operator
    // is left with, not on the log.
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { router } = renderAt([ROUTES.audit]);

    expect(await screen.findByRole('heading', { name: "Couldn't open the page" })).toBeInTheDocument();
    // An identifier, and nothing from the error itself.
    expect(screen.queryByText(/this page throws while rendering/)).not.toBeInTheDocument();
    expect(screen.getByText(/^[0-9A-F]{8}$/)).toBeInTheDocument();
    expect(logged).toHaveBeenCalled();

    // The top bar survived, and still navigates.
    const link = screen.getByRole('link', { name: label('nav.home') });
    await userEvent.click(link);

    expect(await screen.findByRole('heading', { name: label('nav.items.overview') })).toBeInTheDocument();
    expect(router.location.pathname).toBe(ROUTES.overview);
    logged.mockRestore();
  });

  it('has a top bar and no collapsible left rail', async () => {
    storeSession({ token: 'tok' });
    renderAt([ROUTES.overview]);
    await screen.findByRole('heading', { name: label('nav.items.overview') });

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /collapse the navigation/i })).toBeNull();
  });
});

/*
 * The real route table, not the stub one above. A member is a self role: the
 * console is not shown to them at all, so they are sent to their own devices.
 */
function stubSignedInAs(user: Record<string, unknown>) {
  vi.stubGlobal('matchMedia', ((query: string) => ({
    matches: query.includes('min-width'),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/auth/me') return jsonResponse({ user });
      if (url === '/api/nodes') return jsonResponse({ nodes: [] });
      if (url === '/api/features') return jsonResponse({ cloud_pc: false });
      if (url === '/api/stats/overview') return jsonResponse({ active_nodes: 0, total_nodes: 0 });
      return jsonResponse({});
    }) as unknown as typeof fetch
  );
  vi.stubGlobal(
    'WebSocket',
    class {
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onmessage: (() => void) | null = null;
      close() {}
    } as unknown as typeof WebSocket
  );
}

function renderRealRoutes(initialEntries: string[]) {
  const router = testRouter(routes, initialEntries[0]!);
  const client = createQueryClient();
  client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, refetchInterval: false } });
  renderUI(
    <QueryClientProvider client={client}>
      {router.element((routed) => (
        <AuthProvider>{routed}</AuthProvider>
      ))}
    </QueryClientProvider>
  );
  return router;
}

describe('the real routes by role', () => {
  beforeEach(() => {
    localStorage.clear();
    resetConnectionState();
    resetPageFocusHistory();
    storeSession({ token: 'tok' });
  });

  afterEach(() => {
    clearSession();
    vi.unstubAllGlobals();
  });

  it('names the tab of a page of the portal too', async () => {
    stubSignedInAs({ id: 'u2', username: 'mina', role: 'user', org_role: 'member' });
    renderRealRoutes([ROUTES.me]);

    await waitFor(() => expect(document.title).toBe(`${label('nav.items.me')} · NeroNet`));
  });

  it('a member opening /overview lands on /me', async () => {
    stubSignedInAs({ id: 'u2', username: 'mina', role: 'user', org_role: 'member' });
    const router = renderRealRoutes([ROUTES.overview]);

    await waitFor(() => expect(router.location.pathname).toBe(ROUTES.me));
  });

  it('/me renders without the console top bar', async () => {
    stubSignedInAs({ id: 'u2', username: 'mina', role: 'user', org_role: 'member' });
    renderRealRoutes([ROUTES.me]);

    expect(
      await screen.findByRole('heading', { name: i18n.t('me.title', { ns: 'portal' }) }, { timeout: 3000 })
    ).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull();
  });

  it('/help/glossary renders the glossary for an administrator', async () => {
    stubSignedInAs({ id: 'u1', username: 'admin', role: 'super-admin' });
    const router = renderRealRoutes([ROUTES.glossary]);

    expect(await screen.findByRole('heading', { name: /glossary/i }, { timeout: 3000 })).toBeInTheDocument();
    expect(router.location.pathname).toBe(ROUTES.glossary);
  });
});
