import { QueryClientProvider } from '@tanstack/react-query';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { createQueryClient } from '../services/queries';
import { expectAccessibleInBothThemes, renderUI } from '../test/harness';
import { stubLayout } from '../test/layout';
import { BottomTabBar } from './BottomTabBar';
import SignBar from './SignBar';

const auth = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, role: null, isAuthenticated: true, logout: async () => {} })
}));

afterEach(() => vi.unstubAllGlobals());

const label = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'chrome', ...options });
const item = (id: string) => label(`nav.items.${id}`);

interface Options {
  size?: 'desktop' | 'tablet' | 'phone';
  path?: string;
  cloudPc?: boolean;
  nukeArmed?: boolean;
  quarantined?: number;
  waiting?: number;
}

function asUser(role: string) {
  auth.user = {
    id: 'u1',
    username: 'someone',
    role: role === 'super-admin' ? 'super-admin' : 'user',
    org_role: role === 'super-admin' ? null : role
  };
}

function shell({ size = 'desktop', path = '/nodes', cloudPc = false, nukeArmed, quarantined, waiting }: Options) {
  const props = {
    features: { cloud_pc: cloudPc },
    nodeCount: 3,
    reachableCount: 2,
    quarantinedCount: quarantined,
    waitingCount: waiting,
    nukeArmed
  };
  return (
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <SignBar {...props} />
        {size === 'phone' && <BottomTabBar {...props} />}
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderShell(role: string, options: Options = {}) {
  asUser(role);
  stubLayout(options.size ?? 'desktop');
  return renderUI(shell(options));
}

const groups = () =>
  within(screen.getByRole('navigation', { name: label('nav.landmark') }))
    .queryAllByRole('link')
    .map((link) => link.textContent?.trim());
const stops = () =>
  within(screen.getByRole('navigation', { name: label('nav.stops') }))
    .getAllByRole('link')
    .map((link) => link.textContent?.replace(/\d.*$/, '').trim());

describe('the groups and their stops, by role', () => {
  it('shows a platform administrator the three groups and Settings, and the pages of the current group in order', () => {
    renderShell('super-admin');
    expect(groups()).toEqual([
      label('nav.groups.network'),
      label('nav.groups.access'),
      label('nav.groups.security'),
      item('settings')
    ]);
    expect(stops()).toEqual([item('overview'), item('topology'), item('nodes'), item('subnets')]);
  });

  it.each([
    ['super-admin', '/acls', ['services', 'acls', 'users', 'peering']],
    ['super-admin', '/risk', ['risk', 'decoys', 'audit', 'privacy', 'nuke', 'onion']],
    ['auditor', '/acls', ['services', 'acls']],
    ['auditor', '/risk', ['risk', 'decoys', 'audit', 'privacy']],
    ['network_admin', '/acls', ['services', 'acls']],
    ['admin', '/risk', ['risk', 'decoys', 'audit', 'privacy', 'onion']]
  ])('gives %s on %s only what the role may open', (role, path, ids) => {
    renderShell(role, { path });
    expect(stops()).toEqual(ids.map(item));
  });

  it('keeps Settings from a role that may not open it', () => {
    renderShell('auditor');
    expect(groups()).not.toContain(item('settings'));
  });

  it('draws Settings as a line with one stop', () => {
    renderShell('owner', { path: '/settings' });
    expect(stops()).toEqual([item('settings')]);
  });

  it('lists virtual computers only when the feature is on', () => {
    const { unmount } = renderShell('owner');
    expect(stops()).not.toContain(item('cloudpc'));
    unmount();
    renderShell('owner', { cloudPc: true });
    expect(stops()).toContain(item('cloudpc'));
  });

  it('marks the group and the page the address is in', () => {
    renderShell('super-admin', { path: '/nodes/abc' });
    expect(screen.getByRole('link', { name: label('nav.groups.network') })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('link', { name: label('nav.groups.access') })).not.toHaveAttribute('aria-current');
    const line = screen.getByRole('navigation', { name: label('nav.stops') });
    expect(within(line).getByRole('link', { name: new RegExp(item('nodes')) })).toHaveAttribute('aria-current', 'page');
    expect(line.querySelectorAll('[aria-current]')).toHaveLength(1);
  });

  it('offers My devices in the account menu for every console role', async () => {
    for (const role of ['super-admin', 'owner', 'admin', 'network_admin', 'auditor', 'member', 'user']) {
      const { unmount } = renderShell(role);
      await userEvent.click(screen.getByRole('button', { name: new RegExp(`^${label('header.accountMenu')}`) }));
      expect(await screen.findByRole('link', { name: item('me') }), role).toHaveAttribute('href', '/me');
      unmount();
    }
  });
});

describe('the bar on a tablet and a phone', () => {
  it('keeps the groups in the sign bar on a tablet', () => {
    renderShell('auditor', { size: 'tablet', path: '/acls' });
    expect(groups()).toEqual([label('nav.groups.network'), label('nav.groups.access'), label('nav.groups.security')]);
  });

  it('puts the groups at the bottom of a phone, icon and word each, clear of the home indicator', () => {
    const { container } = renderShell('super-admin', { size: 'phone' });
    const tabs = container.querySelector('[data-bottom-tabs]')!;
    expect(tabs.className).toContain('safe-area-inset-bottom');
    expect(tabs.querySelectorAll('svg')).toHaveLength(4);
    expect(groups()).toHaveLength(4);
    expect(stops()).toContain(item('nodes'));
  });

  it('sends a group to the first page the role may open', () => {
    renderShell('auditor', { size: 'phone' });
    expect(screen.getByRole('link', { name: label('nav.groups.security') })).toHaveAttribute('href', '/risk');
  });

  it('has a way to search on a phone, where there is no Ctrl K', () => {
    renderShell('super-admin', { size: 'phone' });
    expect(screen.getByRole('button', { name: i18n.t('open', { ns: 'command' }) })).toBeInTheDocument();
  });

  it('leaves the "none blocked" filler out on a phone', () => {
    renderShell('super-admin', { size: 'phone' });
    const status = screen.getByRole('group', { name: label('status.label') });
    expect(status).toHaveTextContent(label('status.inService', { reachable: 2, total: 3 }));
    expect(status).not.toHaveTextContent(label('status.noneBlocked'));
  });
});

describe('the status in the band', () => {
  it('says how many devices are in service, wait and are blocked, with the way to them', () => {
    renderShell('owner', { quarantined: 2, waiting: 1 });
    expect(screen.getByText(label('status.inService', { reachable: 2, total: 3 }))).toBeInTheDocument();
    for (const name of [label('status.blocked', { count: 2 }), label('status.waiting', { count: 1 })]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', '/nodes');
    }
  });

  it('shows the armed erasure with its words and a button, and nothing when it is not armed', () => {
    const armed = renderShell('super-admin', { nukeArmed: true });
    expect(screen.getByText(label('status.erasureArmed'))).toBeInTheDocument();
    // In the part that sticks, so it stays in sight when the page is scrolled.
    expect(
      screen.getByRole('button', { name: label('status.eraseNow') }).closest('[data-shell-topbar]')
    ).not.toBeNull();
    armed.unmount();
    renderShell('super-admin');
    expect(screen.queryByText(label('status.erasureArmed'))).toBeNull();
  });

  it('uses no uppercase class and no tracked capitals', () => {
    const { container } = renderShell('super-admin', { nukeArmed: true });
    expect(container.querySelectorAll('.uppercase, [class*="tracking-"]')).toHaveLength(0);
  });

  it.each(['desktop', 'phone'] as const)('has no accessibility violations in either theme on a %s', async (size) => {
    asUser('super-admin');
    stubLayout(size);
    await expectAccessibleInBothThemes(shell({ size, nukeArmed: true, waiting: 1 }));
  });
});

describe('who waits for a yes', () => {
  const answers: Record<string, unknown> = {
    '/api/services': { services: [{ requests: [{ id: 'r1' }] }, { requests: [] }] },
    '/api/spaces': { providers: [{ spaces: [{ status: 'waiting' }, { status: 'open' }] }] }
  };
  const stub = () => {
    const fetchMock = vi.fn(
      async (url: RequestInfo | URL) =>
        new Response(JSON.stringify(answers[String(url)] ?? {}), { headers: { 'content-type': 'application/json' } })
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('counts the requests for services and for spaces next to Services, for an administrator', async () => {
    stub();
    renderShell('admin', { path: '/services' });
    const stops = screen.getByRole('navigation', { name: label('nav.stops') });
    expect(
      await within(stops).findByRole('link', {
        name: `${item('services')} ${label('nav.requestCount', { count: 2 })}`
      })
    ).toHaveTextContent('2');
  });

  it.each(['auditor', 'network_admin'])('counts nothing and asks for nothing for the role %s', (role) => {
    const fetchMock = stub();
    renderShell(role, { path: '/services' });
    expect(fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => /services|spaces/.test(url))).toEqual([]);
  });
});
