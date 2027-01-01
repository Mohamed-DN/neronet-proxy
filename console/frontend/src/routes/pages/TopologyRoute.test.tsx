import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { MemoryRouter, Route, Routes } from 'react-router';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TopologyRoute from './TopologyRoute';
import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { ShellProvider } from '../shell';
import { createQueryClient } from '../../services/queries/client';
import type { TopologyNode, TopologyLink, Compartment } from '../../services/types';
import '../../i18n';

const mockStandardNodes: TopologyNode[] = [
  {
    id: 'svrn-node-rome',
    name: 'Rome Gateway Alpha',
    role: 'RELAY',
    country: 'IT',
    overlay_ipv4: '10.200.0.1',
    is_healthy: true,
    is_quarantined: false,
    latency_ms: 14.5,
    compartment_id: 'cmp-standard',
    compartment_name: 'Corporate Ops',
    is_ghost_vault: false
  },
  {
    id: 'svrn-node-berlin',
    name: 'Berlin Exit Bravo',
    role: 'EXIT_BRIDGE',
    country: 'DE',
    overlay_ipv4: '10.200.0.2',
    is_healthy: true,
    is_quarantined: false,
    latency_ms: null, // Unmeasured round trip (truthfulness)
    compartment_id: 'cmp-standard',
    compartment_name: 'Corporate Ops',
    is_ghost_vault: false
  }
];

const mockGhostNode: TopologyNode = {
  id: 'svrn-node-ghost-01',
  name: 'Black Ops Ghost Ingress',
  role: 'HYBRID',
  country: 'CH',
  overlay_ipv4: '10.200.99.1',
  is_healthy: true,
  is_quarantined: false,
  latency_ms: 8.2,
  compartment_id: 'cmp-ghost',
  compartment_name: 'Black Ops Secret Vault',
  is_ghost_vault: true
};

const mockStandardCompartments: Compartment[] = [
  {
    id: 'cmp-standard',
    organization_id: 'org-sovereign',
    name: 'Corporate Ops',
    slug: 'corporate-ops',
    subnet_cidr: '100.64.1.0/24',
    is_hidden: false
  }
];

const mockGhostCompartment: Compartment = {
  id: 'cmp-ghost',
  organization_id: 'org-sovereign',
  name: 'Black Ops Secret Vault',
  slug: 'black-ops-vault',
  subnet_cidr: '100.64.99.0/24',
  is_hidden: true
};

const mockLinks: TopologyLink[] = [
  {
    source: 'svrn-node-rome',
    target: 'svrn-node-berlin',
    protocol: 'wireguard'
  }
];

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

/** The session, as far as the map asks: whether it has the hidden segments open. */
function Session({ access, children }: { access: string; children: React.ReactNode }) {
  const [held, noteAccess] = useState(access);
  const auth = { user: { id: 'usr-1', username: 'anna', compartment_access: held }, noteAccess };
  return <AuthContext.Provider value={auth as unknown as AuthValue}>{children}</AuthContext.Provider>;
}

function renderTopology(initialEntries = ['/topology'], theme: 'light' | 'dark' = 'light', access = 'standard') {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { retry: false, refetchOnWindowFocus: false }
  });

  return renderUI(
    <QueryClientProvider client={queryClient}>
      <Session access={access}>
        <ShellProvider>
          <MemoryRouter initialEntries={initialEntries}>
            <Routes>
              <Route path="/topology" element={<TopologyRoute />} />
              <Route path="/nodes/:id" element={<div data-testid="node-detail-route">Node Detail Page</div>} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </Session>
    </QueryClientProvider>,
    { theme }
  );
}

/** A stop on the map; its name for a screen reader starts with the device name. */
async function station(name: string) {
  return within(await screen.findByTestId('transit-map')).getByRole('button', {
    name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s?,`)
  });
}

async function openDevice(user: ReturnType<typeof userEvent.setup>, name: string) {
  (await station(name)).focus();
  await user.keyboard('{Enter}');
  return screen.getByRole('complementary');
}

async function openConnection(user: ReturnType<typeof userEvent.setup>, from: string, to: string) {
  const inspector = await openDevice(user, from);
  await user.click(within(inspector).getByRole('button', { name: `Connection: ${from} — ${to}` }));
}

const stops = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('[data-station-id]')].map((stop) => stop.dataset.stationId);

/** The lines that leave the picked device: each branch with its kind and the devices on it. */
const branches = () =>
  [...screen.getByTestId('route-map').querySelectorAll<HTMLElement>('[data-branch]')].map((branch) => ({
    key: branch.dataset.branch,
    devices: [...branch.querySelectorAll('li > button:first-of-type')].map((stop) => stop.textContent)
  }));

const device = (id: string, name: string, over: Partial<TopologyNode> = {}): TopologyNode => ({
  ...mockStandardNodes[0]!,
  id,
  name,
  role: 'CLIENT_ORIGIN',
  ...over
});

function serveTopology(nodes: TopologyNode[], links: TopologyLink[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.includes('/api/stats/topology') ? jsonResponse({ nodes, links }) : jsonResponse({})
    )
  );
}

describe('Network map: readable, honest and keyboard-first', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/stats/topology'))
          return jsonResponse({
            nodes: mockStandardNodes.map((node, index) => ({
              ...node,
              is_healthy: index !== 0,
              is_quarantined: index === 1
            })),
            links: [{ ...mockLinks[0], mode: 'derp', is_visible: true }],
            total_nodes: 2
          });
        if (url.includes('/api/compartments')) return jsonResponse({ compartments: mockStandardCompartments });
        return jsonResponse({});
      }) as unknown as typeof fetch
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('draws one stop per device and opens its lines from the keyboard, with one step in the tab order', async () => {
    const user = userEvent.setup();
    const { container } = renderTopology();
    const rome = await station('Rome Gateway Alpha');
    const berlin = await station('Berlin Exit Bravo');
    expect(stops(container)).toHaveLength(2);
    expect(container.querySelectorAll('[data-station-id][tabindex="0"]')).toHaveLength(1);

    const [first, second] = stops(container)[0] === 'svrn-node-rome' ? [rome, berlin] : [berlin, rome];
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(second).toHaveFocus();
    await user.keyboard('{Home}');
    expect(first).toHaveFocus();
    await user.keyboard('{End}{Enter}');
    expect(second).toHaveAttribute('aria-pressed', 'true');
    const details = screen.getByRole('complementary');
    expect(within(details).getByRole('heading', { level: 2 })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Close details' }));
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    expect(second).toHaveFocus();
  });

  it('shows direct, relayed, gateway and blocked ways as different branches once measured', async () => {
    serveTopology(
      [
        device('me', 'Laptop'),
        device('nas', 'NAS'),
        device('far', 'Far server'),
        device('gw', 'Office gateway', { is_profile_gateway: true }),
        device('phone', 'Phone', { device_kind: 'profile', gateway_node_id: 'gw' }),
        device('cam', 'Camera')
      ],
      [
        { source: 'me', target: 'nas', transport: 'direct' },
        { source: 'far', target: 'me', transport: 'relayed', transport_relay_id: 'relay-fra' },
        { source: 'me', target: 'gw' },
        { source: 'me', target: 'phone' },
        { source: 'me', target: 'cam', is_visible: false },
        { source: 'nas', target: 'cam' }
      ]
    );
    const user = userEvent.setup();
    const { container } = renderTopology();
    await openDevice(user, 'Laptop');
    expect(branches()).toEqual([
      { key: 'direct', devices: ['NAS, Direct'] },
      { key: 'via:gw', devices: ['Phone, Allowed, not measured'] },
      { key: 'via:relay-fra', devices: ['Far server, Through a relay'] },
      { key: 'unmeasured', devices: ['Office gateway, Allowed, not measured'] },
      { key: 'blocked', devices: ['Camera, Blocked by a rule'] }
    ]);
    expect(screen.getByRole('region', { name: 'Through Office gateway, 1' })).toBeInTheDocument();

    // On the map only the stop a rule stops carries a barrier, and it says so in words.
    expect([...container.querySelectorAll<HTMLElement>('[data-stopped]')].map((s) => s.dataset.stationId)).toEqual([
      'cam'
    ]);
    expect(await station('Camera')).toHaveAccessibleName(/not reachable from here$/);

    // From a branch to the next device, and to the connection itself.
    await user.click(within(screen.getByTestId('route-map')).getByRole('button', { name: /^NAS/ }));
    expect(within(screen.getByRole('complementary')).getByRole('heading', { name: 'NAS' })).toBeVisible();
    expect(screen.getByRole('complementary')).toHaveFocus();
  });

  const drawnWays = (container: HTMLElement): Record<string, string> =>
    Object.fromEntries(
      [...container.querySelectorAll<SVGElement>('[data-way]')].map((way) => [
        way.dataset.way,
        way.dataset.wayKind + (way.hasAttribute('data-faint') ? ', faint' : '')
      ])
    );

  it('draws every connection of a small network on the map, and follows those of the picked device', async () => {
    serveTopology(
      [
        device('a', 'Laptop'),
        device('b', 'NAS'),
        device('c', 'Camera'),
        device('d', 'Printer', { is_quarantined: true })
      ],
      [
        { source: 'a', target: 'b', transport: 'direct' },
        { source: 'c', target: 'a', is_visible: false },
        { source: 'b', target: 'c', transport: 'relayed' },
        { source: 'b', target: 'd' }
      ]
    );
    const user = userEvent.setup();
    const { container } = renderTopology();
    await station('Laptop');
    expect(screen.getByTestId('transit-map')).toHaveAttribute('data-layout', 'ring');
    expect(drawnWays(container)).toEqual({
      'a|b': 'direct',
      'a|c': 'blocked',
      'b|c': 'relayed',
      'b|d': 'quarantined'
    });
    await openDevice(user, 'Laptop');
    expect(drawnWays(container)).toEqual({
      'a|b': 'direct',
      'a|c': 'blocked',
      'b|c': 'relayed, faint',
      'b|d': 'quarantined, faint'
    });
    // The key counts what is looked at.
    expect(screen.getByRole('heading', { name: 'Connections of Laptop' })).toBeInTheDocument();
    expect([...container.querySelectorAll('[data-link-count]')].map((item) => item.textContent)).toEqual([
      'Direct 1',
      'Blocked by a rule 1'
    ]);

    // A connection opens from its own line too.
    await user.click(container.querySelector('[data-way-hit="a|c"]')!);
    expect(within(screen.getByRole('complementary')).getByRole('button', { name: 'Unblock connection' })).toBeVisible();
    expect(container.querySelector('[data-way="a|c"]')).toHaveAttribute('data-selected');
  });

  it('keeps many connections in the background until a device is picked, except those a rule blocks', async () => {
    const nodes = Array.from({ length: 10 }, (_, i) => device(`n${i}`, `Node ${i}`));
    serveTopology(
      nodes,
      nodes.flatMap((a, i) =>
        nodes.slice(i + 1).map((b) => ({ source: a.id, target: b.id, is_visible: !(i === 0 && b.id === 'n1') }))
      )
    );
    const user = userEvent.setup();
    const { container } = renderTopology();
    await station('Node 0');
    const clear = () => Object.values(drawnWays(container)).filter((kind) => !kind.endsWith('faint'));
    expect(clear()).toEqual(['blocked']);
    await openDevice(user, 'Node 5');
    expect(clear()).toHaveLength(9);
  });

  it('counts devices, not connections, beside "a device is switched off"', async () => {
    const off = { last_seen_at: '2020-01-01T00:00:00Z' };
    const nodes = [device('a', 'Laptop'), device('b', 'NAS', off), device('c', 'Camera', off)];
    serveTopology(nodes, [
      { source: 'a', target: 'b' },
      { source: 'a', target: 'c' },
      { source: 'b', target: 'c' }
    ]);
    const { container } = renderTopology();
    await station('Laptop');
    expect(container.querySelector('[data-link-count="offline"]')).toHaveTextContent("A device isn't connected 2");
  });

  it('highlights the devices in one state, and goes back to all of them', async () => {
    const user = userEvent.setup();
    const { container } = renderTopology();
    await station('Rome Gateway Alpha');
    const filter = within(screen.getByRole('list', { name: 'Device status' })).getByRole('button', {
      name: 'Blocked 1'
    });
    const faint = () =>
      [...container.querySelectorAll<HTMLElement>('[data-faint][data-station-id]')].map(
        (stop) => stop.dataset.stationId
      );
    await user.click(filter);
    expect(filter).toHaveAttribute('aria-pressed', 'true');
    expect(faint()).toEqual(['svrn-node-rome']);
    await user.click(filter);
    expect(faint()).toEqual([]);
  });

  it('never shows a configured mode as a measured path, and says so rather than 0', async () => {
    const user = userEvent.setup();
    const { container } = renderTopology();
    await openDevice(user, 'Rome Gateway Alpha');
    // mode: 'derp' is a preference nothing measures; an isolated end decides the line.
    expect(branches().map((branch) => branch.key)).toEqual(['quarantined']);
    expect([...container.querySelectorAll('[data-link-count]')].map((item) => item.textContent)).toEqual([
      'A device is blocked 1'
    ]);
    expect(screen.getByText(/^Direct and relayed paths aren't measured yet/)).toBeInTheDocument();
  });

  it('gives gateways, profile devices and ordinary devices their own words', async () => {
    serveTopology(
      [
        device('gw', 'Gateway', { is_profile_gateway: true }),
        device('phone', 'Phone', { device_kind: 'profile' }),
        device('laptop', 'Laptop')
      ],
      []
    );
    const user = userEvent.setup();
    renderTopology();
    expect(await station('Gateway')).toHaveAccessibleName(/Gateway or exit node/);
    expect(await station('Phone')).toHaveAccessibleName(/With the WireGuard app/);
    await openDevice(user, 'Laptop');
    expect(screen.getByText(/^No connections from here/)).toBeInTheDocument();
  });

  it('reports a device with problems accurately in the details and in the list view', async () => {
    const user = userEvent.setup();
    renderTopology();
    const inspector = await openDevice(user, 'Rome Gateway Alpha');
    expect(within(inspector).getByText('Not connected')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^List$/i }));
    expect(screen.getByText('Not connected')).toBeInTheDocument();
  });

  it('finds a device, marks the others faint and opens its details', async () => {
    const user = userEvent.setup();
    const { container } = renderTopology();
    await station('Berlin Exit Bravo');
    const search = screen.getByRole('combobox', { name: /^Search devices$/i });
    await user.type(search, 'berl');
    expect(search).toHaveFocus();
    expect(screen.getByRole('option', { name: /Berlin Exit Bravo/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('1 device found')).toBeInTheDocument();
    expect(container.querySelector('[data-station-id="svrn-node-rome"]')).toHaveAttribute('data-faint', 'true');
    expect(container.querySelector('[data-station-id="svrn-node-berlin"]')).not.toHaveAttribute('data-faint');
    await user.keyboard('{Enter}');
    expect(within(screen.getByRole('complementary')).getByRole('heading', { name: 'Berlin Exit Bravo' })).toBeVisible();
  });

  it('draws a hundred devices as stops, and folds a longer list of ways until asked', async () => {
    const nodes = Array.from({ length: 100 }, (_, i) =>
      device(`n-${i}`, `Node ${String(i).padStart(2, '0')}`, {
        compartment_id: `group-${i % 10}`,
        compartment_name: `Group ${i % 10}`,
        country: i < 40 ? 'DE' : i < 70 ? 'IT' : null
      })
    );
    serveTopology(
      nodes,
      nodes.slice(1).map((node, i) => ({ source: 'n-0', target: node.id, is_visible: i !== 0 }))
    );
    const user = userEvent.setup();
    const { container } = renderTopology();
    await station('Node 00');
    expect(stops(container)).toHaveLength(100);
    expect(container.querySelectorAll('[data-line]')).toHaveLength(10);
    await openDevice(user, 'Node 00');
    expect(branches().map((branch) => branch.devices.length)).toEqual([6, 1]);
    await user.click(screen.getByRole('button', { name: 'Show 92 more devices' }));
    expect(branches().map((branch) => branch.devices.length)).toEqual([98, 1]);

    // One line by itself, then the same devices grouped by country with one line for the unknown ones.
    await user.click(screen.getByRole('combobox', { name: 'Segment' }));
    await user.click(screen.getByRole('option', { name: 'Group 3' }));
    expect(stops(container)).toHaveLength(10);
    await user.click(screen.getByRole('combobox', { name: 'Group by' }));
    await user.click(screen.getByRole('option', { name: 'Country' }));
    expect(stops(container)).toHaveLength(100);
    expect(container.querySelectorAll('[data-line]')).toHaveLength(3);
    expect(screen.getByTestId('transit-map')).toHaveTextContent(/Location unknown\s*30 devices/);
  });

  it('draws a map too large to read as one stop per line, and opens a line from it', async () => {
    const nodes = Array.from({ length: 320 }, (_, i) =>
      device(`n-${i}`, `Node ${i}`, { compartment_id: `group-${i % 4}`, compartment_name: `Group ${i % 4}` })
    );
    serveTopology(nodes, []);
    const user = userEvent.setup();
    const { container } = renderTopology();
    expect(await screen.findByText(/many devices, each segment shows as one node\. Open one/)).toBeInTheDocument();
    expect(stops(container)).toEqual(['line:group-0', 'line:group-1', 'line:group-2', 'line:group-3']);
    await user.click(container.querySelector('[data-station-id="line:group-2"]')!);
    expect(stops(container)).toHaveLength(80);
    // A search reaches a device on a line that is not drawn.
    await user.type(screen.getByRole('combobox', { name: /^Search devices$/i }), 'Node 301{Enter}');
    expect(await station('Node 301')).toHaveAttribute('aria-pressed', 'true');
  });

  it.each(['light', 'dark'] as const)('has no accessibility violation with a device picked (%s)', async (theme) => {
    const user = userEvent.setup();
    const { container } = renderTopology(['/topology'], theme);
    await openDevice(user, 'Rome Gateway Alpha');
    await expectNoAxeViolations(container);
  });

  it('tells a lone device what to do next', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes('/api/stats/topology')
          ? jsonResponse({ nodes: [mockStandardNodes[0]], links: [] })
          : jsonResponse({})
      )
    );
    renderTopology();
    expect(await screen.findByText('Only one device')).toBeInTheDocument();
    expect(screen.getByText('Connect another one to see how your devices reach each other.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect a device' })).toBeInTheDocument();
  });
});

describe('WP-406: TopologyRoute (Interactive Topology & Ghost Vaults Dynamic Unlock)', () => {
  let isVaultUnlocked = false;

  beforeEach(() => {
    isVaultUnlocked = false;
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Initial Standard Tier: Ghost Vaults are strictly concealed (Plausible Deniability)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({
            nodes: mockStandardNodes,
            links: mockLinks,
            total_nodes: 2,
            policy_is_open: false,
            mesh_scope: 'global'
          });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({
            compartments: mockStandardCompartments
          });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    const user = userEvent.setup();
    const { container } = renderTopology();

    // Verify Page Title and Controls
    expect(await screen.findByRole('heading', { name: 'Network map', level: 1 })).toBeInTheDocument();
    expect((await screen.findAllByText('Hidden segments: not visible')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Show hidden segments' })).toBeInTheDocument();

    // Switch to ^List$ view to verify DOM content easily
    const listBtn = screen.getByRole('button', { name: /^List$/i });
    await user.click(listBtn);

    // Standard nodes must be in document
    expect(screen.getByText('Rome Gateway Alpha')).toBeInTheDocument();
    expect(screen.getByText('Berlin Exit Bravo')).toBeInTheDocument();

    // Ghost Vault node must NOT exist in the document (Plausible deniability)
    expect(screen.queryByText('Black Ops Ghost Ingress')).not.toBeInTheDocument();
    expect(screen.queryByText('Black Ops Secret Vault')).not.toBeInTheDocument();

    // Truthfulness: unmeasured round trip on Berlin Exit Bravo renders as '—'
    expect(screen.getAllByText('Not measured').length).toBeGreaterThan(0);

    // Accessibility check: zero severe or critical violations
    await expectNoAxeViolations(container);
  });

  it('2. Dynamic Unlock: entering master vault password reveals hidden Ghost Vaults', async () => {
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/compartments/unlock') && init?.method === 'POST') {
        const body = JSON.parse((init.body as string) || '{}');
        if (body.password === 'ValidMasterVaultPassword!') {
          isVaultUnlocked = true;
          return jsonResponse({
            success: true,
            compartment_access: 'root',
            token: 'elevated-root-token'
          });
        }
        return jsonResponse({ error: 'Invalid master authorization password.' }, 401);
      }
      if (url.includes('/api/stats/topology')) {
        return jsonResponse({
          nodes: isVaultUnlocked ? [...mockStandardNodes, mockGhostNode] : mockStandardNodes,
          links: mockLinks,
          total_nodes: isVaultUnlocked ? 3 : 2,
          policy_is_open: false,
          mesh_scope: 'global'
        });
      }
      if (url.includes('/api/compartments')) {
        return jsonResponse({
          compartments: isVaultUnlocked ? [...mockStandardCompartments, mockGhostCompartment] : mockStandardCompartments
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);

    const user = userEvent.setup();
    renderTopology();

    // Click Unlock Ghost Vaults button
    const unlockBtn = await screen.findByRole('button', { name: 'Show hidden segments' });
    await user.click(unlockBtn);

    // Dialog appears
    expect(screen.getByRole('heading', { name: 'Hidden segments', level: 2 })).toBeInTheDocument();

    // Enter master password
    const passwordInput = screen.getByPlaceholderText('Enter the unlock password');
    await user.type(passwordInput, 'ValidMasterVaultPassword!');

    // Click Authorize & Unlock
    const confirmBtn = screen.getByRole('button', { name: 'Show' });
    await user.click(confirmBtn);

    // Verify API called
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/compartments/unlock'),
        expect.objectContaining({ method: 'POST' })
      );
    });

    // Badge updates to Ghost Vaults Active and button changes to Lock Ghost Vaults
    await waitFor(() => {
      expect(screen.getAllByText('Hidden segments: visible').length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: 'Hide hidden segments' })).toBeInTheDocument();
    });

    // Switch to List view
    const listBtn = screen.getByRole('button', { name: /^List$/i });
    await user.click(listBtn);

    // Ghost node and compartment now revealed!
    expect(screen.getByText('Black Ops Ghost Ingress')).toBeInTheDocument();
    expect(screen.getByText('Black Ops Secret Vault')).toBeInTheDocument();
    expect(screen.getByText('Hidden device')).toBeInTheDocument();
  });

  it('3. Invalid Password: shows error and preserves plausible deniability', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/auth/refresh')) {
          return jsonResponse({ error: 'No active session.' }, 401);
        }
        if (url.includes('/api/compartments/unlock') && init?.method === 'POST') {
          return jsonResponse({ error: 'Invalid master authorization password.' }, 401);
        }
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({
            nodes: mockStandardNodes,
            links: mockLinks,
            total_nodes: 2
          });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({ compartments: mockStandardCompartments });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    const user = userEvent.setup();
    renderTopology();

    const unlockBtn = await screen.findByRole('button', { name: 'Show hidden segments' });
    await user.click(unlockBtn);

    const passwordInput = screen.getByPlaceholderText('Enter the unlock password');
    await user.type(passwordInput, 'WrongPassword!');

    const confirmBtn = screen.getByRole('button', { name: 'Show' });
    await user.click(confirmBtn);

    // Error is displayed
    expect(await screen.findByText('Incorrect password. Try again.')).toBeInTheDocument();

    // Vault remains locked
    expect((await screen.findAllByText('Hidden segments: not visible')).length).toBeGreaterThan(0);
  });

  it('4. Lock Ghost Vaults: immediately conceals secret nodes and reverts tier', async () => {
    isVaultUnlocked = true;
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/compartments/lock') && init?.method === 'POST') {
        isVaultUnlocked = false;
        return jsonResponse({
          success: true,
          compartment_access: 'standard',
          token: 'standard-token'
        });
      }
      if (url.includes('/api/stats/topology')) {
        return jsonResponse({
          nodes: isVaultUnlocked ? [...mockStandardNodes, mockGhostNode] : mockStandardNodes,
          links: mockLinks,
          total_nodes: isVaultUnlocked ? 3 : 2
        });
      }
      if (url.includes('/api/compartments')) {
        return jsonResponse({
          compartments: isVaultUnlocked ? [...mockStandardCompartments, mockGhostCompartment] : mockStandardCompartments
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch);

    const user = userEvent.setup();
    renderTopology(['/topology'], 'light', 'root');

    // Initially active
    const lockBtn = await screen.findByRole('button', { name: 'Hide hidden segments' });
    expect((await screen.findAllByText('Hidden segments: visible')).length).toBeGreaterThan(0);

    // Click lock
    await user.click(lockBtn);

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/api/compartments/lock'),
        expect.objectContaining({ method: 'POST' })
      );
    });

    // Reverted back to Inactive
    await waitFor(() => {
      expect(screen.getAllByText('Hidden segments: not visible').length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: 'Show hidden segments' })).toBeInTheDocument();
    });
  });

  it('5. Search and Role filtering filters visible nodes accurately', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({
            nodes: mockStandardNodes,
            links: mockLinks,
            total_nodes: 2
          });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({ compartments: mockStandardCompartments });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    const user = userEvent.setup();
    renderTopology();

    // Switch to List view
    const listBtn = await screen.findByRole('button', { name: /^List$/i });
    await user.click(listBtn);

    // Type "Rome" in search
    const searchInput = screen.getByPlaceholderText('Search devices');
    await user.type(searchInput, 'Rome');

    expect(screen.getByText('Rome Gateway Alpha')).toBeInTheDocument();
    expect(screen.queryByText('Berlin Exit Bravo')).not.toBeInTheDocument();
  });

  it('6. Empty mesh topology renders friendly empty state', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({
            nodes: [],
            links: [],
            total_nodes: 0
          });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({ compartments: [] });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    renderTopology();

    expect(await screen.findByText('No devices yet')).toBeInTheDocument();
    expect(screen.getByText('Connect your first device and it will appear here.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect a device' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Map$/ })).not.toBeInTheDocument();
  });
});

describe('Topology canvas: cutting links and staying readable at scale', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('7. Cutting a connection writes a DROP rule in each direction between the two overlay IPs', async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/acl/rules') && init?.method === 'POST') {
          const body = JSON.parse((init.body as string) || '{}');
          posted.push(...body.rules);
          return jsonResponse({ rules: body.rules, epoch: 2 }, 201);
        }
        if (url.includes('/api/acl/rules')) {
          return jsonResponse({ rules: [], epoch: 1, policy_is_open: true, count: 0 });
        }
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({ nodes: mockStandardNodes, links: mockLinks, total_nodes: 2, policy_is_open: true });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({ compartments: mockStandardCompartments });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    const user = userEvent.setup();
    renderTopology();

    await openConnection(user, 'Rome Gateway Alpha', 'Berlin Exit Bravo');
    await user.click(screen.getByRole('button', { name: 'Block connection' }));
    await user.click(
      within(await screen.findByRole('dialog', { name: 'Block this connection?' })).getByRole('button', {
        name: 'Block connection'
      })
    );

    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted).toEqual([
      expect.objectContaining({
        source_cidr: '10.200.0.1/32',
        destination_cidr: '10.200.0.2/32',
        protocol: 'ALL',
        action: 'DROP'
      }),
      expect.objectContaining({
        source_cidr: '10.200.0.2/32',
        destination_cidr: '10.200.0.1/32',
        protocol: 'ALL',
        action: 'DROP'
      })
    ]);
  });

  it('8. Restoring a cut connection deletes the DROP rules for that pair and no other', async () => {
    const deleted: string[] = [];
    const rules = [
      { id: 'acl-a', source_cidr: '10.200.0.1/32', destination_cidr: '10.200.0.2/32', action: 'DROP', protocol: 'ALL' },
      { id: 'acl-b', source_cidr: '10.200.0.2/32', destination_cidr: '10.200.0.1/32', action: 'DROP', protocol: 'ALL' },
      // Same source, different peer: it must survive the restore.
      {
        id: 'acl-other',
        source_cidr: '10.200.0.1/32',
        destination_cidr: '10.200.0.9/32',
        action: 'DROP',
        protocol: 'ALL'
      }
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/acl/rules/') && init?.method === 'DELETE') {
          const id = decodeURIComponent(url.split('/').pop() ?? '');
          deleted.push(id);
          return jsonResponse({ deleted: id, epoch: 3, policy_is_open: true });
        }
        if (url.includes('/api/acl/rules')) {
          return jsonResponse({ rules, epoch: 2, policy_is_open: true, count: rules.length });
        }
        if (url.includes('/api/stats/topology')) {
          return jsonResponse({
            nodes: mockStandardNodes,
            links: [{ ...mockLinks[0], is_visible: false }],
            total_nodes: 2,
            policy_is_open: true
          });
        }
        if (url.includes('/api/compartments')) {
          return jsonResponse({ compartments: mockStandardCompartments });
        }
        return jsonResponse({});
      }) as unknown as typeof fetch
    );

    const user = userEvent.setup();
    renderTopology();

    await openDevice(user, 'Rome Gateway Alpha');
    expect(within(screen.getByRole('complementary')).getByText('Allowed connections: 0')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Connection: Rome Gateway Alpha — Berlin Exit Bravo' }));
    const restore = screen.getByRole('button', { name: 'Unblock connection' });
    // Disabled until the rule list has loaded and the pair's rules are known.
    await waitFor(() => expect(restore).toBeEnabled());
    await user.click(restore);

    await waitFor(() => expect([...deleted].sort()).toEqual(['acl-a', 'acl-b']));
  });
});

/** Serves the map and the rule list; `rules` and the write handlers are per test. */
function serveMap(options: {
  rules?: Array<Record<string, unknown>>;
  links?: TopologyLink[];
  /** What the map says once rules were written or deleted; without it, the same as before. */
  linksAfter?: TopologyLink[];
  onPost?: () => Promise<Response>;
  onDelete?: (id: string) => Promise<Response>;
  posted?: Array<Record<string, unknown>>;
  deleted?: string[];
}) {
  const { rules = [], links = mockLinks, linksAfter = links, posted = [], deleted = [], onPost, onDelete } = options;
  let changed = false;
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/api/acl/rules/') && init?.method === 'DELETE') {
      const id = decodeURIComponent(url.split('/').pop() ?? '');
      deleted.push(id);
      changed = true;
      return onDelete ? onDelete(id) : jsonResponse({ deleted: id, epoch: 3, policy_is_open: true });
    }
    // Both directions are one save: a single rule by itself is refused here.
    if (url.endsWith('/api/acl/rules/batch') && init?.method === 'POST') {
      const body = JSON.parse((init.body as string) || '{}');
      posted.push(...body.rules);
      if (onPost) return onPost();
      changed = true;
      return jsonResponse({ rules: body.rules, epoch: 2 }, 201);
    }
    if (init?.method === 'POST') return jsonResponse({ error: 'unexpected' }, 500);
    if (url.includes('/api/acl/rules')) {
      return jsonResponse({ rules, epoch: 2, policy_is_open: true, count: rules.length });
    }
    if (url.includes('/api/stats/topology')) {
      return jsonResponse({
        nodes: mockStandardNodes,
        links: changed ? linksAfter : links,
        total_nodes: 2,
        policy_is_open: true
      });
    }
    if (url.includes('/api/compartments')) {
      return jsonResponse({ compartments: mockStandardCompartments });
    }
    return jsonResponse({});
  });
}

describe('Network map: blocking is confirmed, atomic and honest', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blocking asks for confirmation first and sends nothing before it', async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', serveMap({ posted }));

    const user = userEvent.setup();
    renderTopology();

    await openConnection(user, 'Rome Gateway Alpha', 'Berlin Exit Bravo');
    await user.click(screen.getByRole('button', { name: 'Block connection' }));

    expect(posted).toHaveLength(0);
    const dialog = await screen.findByRole('dialog', { name: 'Block this connection?' });
    expect(
      within(dialog).getByText(
        "Two blocking rules are added, one for each direction. The two devices won't be able to exchange data."
      )
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Block connection' }));
    await waitFor(() => expect(posted).toHaveLength(2));
  });

  const cut = [{ ...(mockLinks[0] as TopologyLink), is_visible: false }];
  const block = async (user: ReturnType<typeof userEvent.setup>) => {
    await openConnection(user, 'Rome Gateway Alpha', 'Berlin Exit Bravo');
    await user.click(screen.getByRole('button', { name: 'Block connection' }));
    const dialog = await screen.findByRole('dialog', { name: 'Block this connection?' });
    await user.click(within(dialog).getByRole('button', { name: 'Block connection' }));
  };
  const pairRule = (id: string, rest: Record<string, unknown>) => ({
    id,
    source_cidr: '10.200.0.1/32',
    destination_cidr: '10.200.0.2/32',
    action: 'DROP',
    protocol: 'ALL',
    ...rest
  });

  it('a save the server refuses says the link was not blocked, and leaves nothing to undo', async () => {
    const deleted: string[] = [];
    vi.stubGlobal('fetch', serveMap({ deleted, onPost: () => jsonResponse({ error: 'control plane busy' }, 500) }));
    renderTopology();
    await block(userEvent.setup());

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't block the connection. Server error. Try again shortly."
    );
    expect(deleted).toEqual([]);
  });

  it('goes before an earlier rule that allows the pair, and says blocked once the map does', async () => {
    const posted: Array<Record<string, unknown>> = [];
    const rules = [pairRule('acl-allow', { action: 'ACCEPT', priority: 10 })];
    vi.stubGlobal('fetch', serveMap({ rules, posted, linksAfter: cut }));
    renderTopology();
    await block(userEvent.setup());

    expect(await screen.findByText('Connection blocked.')).toBeInTheDocument();
    expect(posted.map((rule) => rule.priority)).toEqual([9, 9]);
    expect(screen.getByRole('button', { name: 'Unblock connection' })).toBeInTheDocument();
  });

  it('never says blocked while the map still shows the pair open', async () => {
    vi.stubGlobal('fetch', serveMap({}));
    renderTopology();
    await block(userEvent.setup());

    expect(await screen.findByRole('alert')).toHaveTextContent("the map doesn't confirm the block");
    expect(screen.queryByText('Connection blocked.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Block connection' })).toBeInTheDocument();
  });

  it('writes nothing when a rule that allows is already first', async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', serveMap({ rules: [pairRule('acl-allow', { action: 'ACCEPT', priority: 1 })], posted }));
    renderTopology();
    await block(userEvent.setup());

    expect(await screen.findByRole('alert')).toHaveTextContent('already has order number 1');
    expect(posted).toEqual([]);
  });

  it('still offers to block a pair with a rule for one direction only, and then stops both', async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', serveMap({ rules: [pairRule('acl-one-way', { priority: 20 })], posted, linksAfter: cut }));
    renderTopology();
    await block(userEvent.setup());

    expect(await screen.findByText('Connection blocked.')).toBeInTheDocument();
    expect(posted.map((rule) => rule.source_cidr)).toEqual(['10.200.0.1/32', '10.200.0.2/32']);
  });

  it('unblocks without touching a disabled rule or one for a single port', async () => {
    const deleted: string[] = [];
    const rules = [
      pairRule('acl-off', { enabled: false }),
      pairRule('acl-ssh', { protocol: 'TCP', port_start: 22, port_end: 22 }),
      pairRule('acl-all', {})
    ];
    const fetchMock = serveMap({ rules, links: cut, linksAfter: mockLinks, deleted });
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
      url.endsWith('/api/acl/rules') && deleted.length > 0
        ? jsonResponse({ rules: rules.slice(0, 2), epoch: 3, policy_is_open: true, count: 2 })
        : fetchMock(url, init)
    );
    const user = userEvent.setup();
    renderTopology();
    await openConnection(user, 'Rome Gateway Alpha', 'Berlin Exit Bravo');
    const unblock = screen.getByRole('button', { name: 'Unblock connection' });
    await waitFor(() => expect(unblock).toBeEnabled());
    await user.click(unblock);

    expect(await screen.findByText('Connection unblocked.')).toBeInTheDocument();
    expect(deleted).toEqual(['acl-all']);
  });

  it('unblocking names the rules still present after the refetch', async () => {
    const rules = [
      { id: 'acl-a', source_cidr: '10.200.0.1/32', destination_cidr: '10.200.0.2/32', action: 'DROP', protocol: 'ALL' },
      { id: 'acl-b', source_cidr: '10.200.0.2/32', destination_cidr: '10.200.0.1/32', action: 'DROP', protocol: 'ALL' }
    ];
    vi.stubGlobal('fetch', serveMap({ rules, links: [{ ...(mockLinks[0] as TopologyLink), is_visible: false }] }));

    const user = userEvent.setup();
    renderTopology();

    await openConnection(user, 'Rome Gateway Alpha', 'Berlin Exit Bravo');
    const unblock = screen.getByRole('button', { name: 'Unblock connection' });
    await waitFor(() => expect(unblock).toBeEnabled());
    await user.click(unblock);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some blocking rules are still there: acl-a, acl-b. Try again.'
    );
  });

  it('a connection that was never measured shows Not measured, not a number', async () => {
    vi.stubGlobal('fetch', serveMap({}));

    const user = userEvent.setup();
    renderTopology();

    const inspector = await openDevice(user, 'Berlin Exit Bravo');
    expect(within(inspector).getByText('Response time')).toBeInTheDocument();
    expect(within(inspector).getAllByText(/Not measured/).length).toBeGreaterThan(0);
    expect(inspector.textContent).not.toMatch(/\d ms/);
  });

  it('the hidden-groups dialog makes no deniability claim', async () => {
    vi.stubGlobal('fetch', serveMap({}));

    const user = userEvent.setup();
    renderTopology();

    await user.click(await screen.findByRole('button', { name: 'Show hidden segments' }));
    const dialog = await screen.findByRole('dialog', { name: 'Hidden segments' });
    expect(dialog.textContent).not.toMatch(/deniab|negabil|plausib/i);
  });

  it.each(['light', 'dark'] as const)('has no axe violations in the %s theme', async (theme) => {
    vi.stubGlobal('fetch', serveMap({}));

    const { container, unmount } = renderTopology(['/topology'], theme);
    await station('Rome Gateway Alpha');
    await expectNoAxeViolations(container, theme);
    unmount();
  });
});
