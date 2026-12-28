import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AclsRoute from './AclsRoute';
import AuthContext, { type AuthValue } from '../../context/AuthContext';
import i18n from '../../i18n';
import { ShellProvider } from '../shell';
import { createQueryClient } from '../../services/queries/client';
import type {
  AclImpact,
  AclImpactPair,
  AclRule,
  AclRulesResponse,
  AclDefaultPolicyResponse,
  CompiledPolicy,
  MeshNode
} from '../../services/types';
import '../../i18n';

const mockRules: AclRule[] = [
  {
    id: 'acl-rule-1',
    priority: 50,
    source_cidr: '100.64.10.0/24',
    destination_cidr: '100.64.0.0/16',
    protocol: 'TCP',
    port_start: 443,
    port_end: 443,
    action: 'ACCEPT',
    description: 'Allow HTTPS traffic between branches',
    enabled: true
  },
  {
    id: 'acl-rule-2',
    priority: 90,
    source_cidr: '100.64.20.0/24',
    destination_cidr: '0.0.0.0/0',
    protocol: 'UDP',
    port_start: 53,
    port_end: 53,
    action: 'DROP',
    description: 'Block external plaintext DNS egress',
    enabled: true
  }
];

const mockNodes: MeshNode[] = [
  {
    id: 'node-core-1',
    name: 'HQ Core Gateway',
    overlay_ipv4: '100.64.10.1',
    role: 'RELAY',
    is_healthy: true,
    is_quarantined: false
  },
  {
    id: 'node-edge-2',
    name: 'Branch Edge 2',
    overlay_ipv4: '100.64.10.2',
    role: 'CLIENT_ORIGIN',
    is_healthy: true,
    is_quarantined: false
  }
];

const mockCompiledPolicy: CompiledPolicy = {
  node_id: 'node-core-1',
  overlay_ipv4: '100.64.10.1',
  epoch: 3,
  inbound_rules: [
    {
      allowed_peer_vip: '100.64.10.2',
      protocol: 'TCP',
      port_ranges: [{ start: 443, end: 443 }],
      action: 'ACCEPT',
      is_directional: true
    }
  ],
  outbound_rules: [
    {
      allowed_peer_vip: '100.64.10.2',
      protocol: 'TCP',
      port_ranges: [{ start: 443, end: 443 }],
      action: 'ACCEPT',
      is_directional: true
    }
  ]
};

const device = (n: MeshNode) => ({ id: n.id, name: n.name ?? n.id, overlay_ipv4: n.overlay_ipv4 ?? '' });

/** The server's answer for these cut pairs, out of six. */
function impactOf(changes: AclImpactPair[]): AclImpact {
  return {
    computed: true,
    devices: 3,
    summary: {
      pairs: 6,
      losing: changes.length,
      gaining: 0,
      unchanged: 6 - changes.length,
      reachable_before: 6,
      reachable_after: 6 - changes.length
    },
    changes,
    truncated: false
  };
}

const cutPair = (from: MeshNode, to: MeshNode): AclImpactPair => ({
  source: device(from),
  destination: device(to),
  before: 'all',
  after: 'none',
  still_open: [],
  lost: [{ protocol: 'TCP', start: 0, end: 65535 }],
  gained: []
});

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

/** The signed-in user as the console reads it: super-admin on users.role, others on org_role. */
function authAs(orgRole: string): AuthValue {
  const user = (orgRole === 'super-admin'
    ? { id: 'usr-root', username: 'root', role: 'super-admin', org_role: null }
    : { id: `usr-${orgRole}`, username: orgRole, role: 'user', org_role: orgRole }) as unknown as NonNullable<
    AuthValue['user']
  >;
  return {
    user,
    role: user.role ?? null,
    token: 'test-token',
    loading: false,
    isAuthenticated: true,
    switchRole: () => {},
    login: async () => user,
    loginFromShared: async () => user,
    loginWithPasskey: async () => user,
    completeMfaSignIn: async () => user,
    logout: async () => {},
    refreshUser: async () => {}
  };
}

function renderAcls(initialEntries = ['/acls'], orgRole = 'admin') {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { retry: false, refetchOnWindowFocus: false }
  });

  return renderUI(
    <AuthContext.Provider value={authAs(orgRole)}>
      <QueryClientProvider client={queryClient}>
        <ShellProvider>
          <MemoryRouter initialEntries={initialEntries}>
            <Routes>
              <Route path="/acls" element={<AclsRoute />} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

/** A save waits until the page has said what it would do. */
async function pressWhenReady(user: ReturnType<typeof userEvent.setup>, button: () => HTMLElement) {
  await waitFor(() => expect(button()).toBeEnabled());
  await user.click(button());
}

/** Picks an option of the open form's list by its label, as a person does. */
async function choose(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(screen.getByRole('combobox', { name: new RegExp(`^${field}`) }));
  await user.click(await screen.findByRole('option', { name: option }));
}

describe('WP-407: AclsRoute (Visual ACL Rule Editor, Policy Routing & Organization Default Policy)', () => {
  let rulesState: AclRule[] = [];
  let defaultPolicyState = 'deny';
  let policyTestsState: Array<Record<string, unknown>> = [];
  let refuseRuleSaves = false;
  let impactAsked: unknown[] = [];
  let batches: Array<{ rules: AclRule[] }> = [];
  let impactAnswer: AclImpact = impactOf([]);
  let groups: Array<{ id: string; name: string }> = [];
  const failure = {
    test_id: 'apt-1',
    organization_id: 'org-test',
    description: 'ops SSH',
    source_ip: '100.64.10.1',
    destination_ip: '100.64.10.2',
    protocol: 'TCP',
    port: 22,
    expect: 'ACCEPT',
    got: 'DROP',
    reason: 'Matched rule #5'
  };

  beforeEach(() => {
    rulesState = [...mockRules];
    defaultPolicyState = 'deny';
    policyTestsState = [];
    refuseRuleSaves = false;
    impactAsked = [];
    batches = [];
    impactAnswer = impactOf([]);
    groups = [];
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setupFetchMock() {
    return vi.fn(async (url: string, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method || 'GET';

      // 1. GET /api/acl/rules
      if (urlStr.includes('/api/acl/rules') && method === 'GET') {
        const payload: AclRulesResponse = {
          rules: rulesState,
          epoch: 3,
          policy_is_open: rulesState.length === 0,
          count: rulesState.length
        };
        return jsonResponse(payload);
      }

      // ADR 0028: policy tests
      if (urlStr.includes('/api/acl/tests/run') && method === 'POST') {
        return jsonResponse({ total: policyTestsState.length, failures: [] });
      }
      if (urlStr.includes('/api/acl/tests') && method === 'GET') {
        return jsonResponse({ tests: policyTestsState });
      }
      if (urlStr.includes('/api/acl/tests') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const test = { id: `apt-${policyTestsState.length + 1}`, ...body };
        policyTestsState.push(test);
        return jsonResponse({ test }, 201);
      }
      if (urlStr.includes('/api/acl/tests/') && method === 'DELETE') {
        const id = urlStr.split('/api/acl/tests/')[1];
        policyTestsState = policyTestsState.filter((t) => t.id !== id);
        return jsonResponse({ deleted: id });
      }
      if (refuseRuleSaves && urlStr.includes('/api/acl/rules') && method !== 'GET') {
        return jsonResponse({ error: 'policy_tests_failed', failures: [failure] }, 409);
      }

      if (urlStr.endsWith('/api/acl/rules/batch') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        batches.push(body);
        return jsonResponse({ rules: body.rules, epoch: 4 }, 201);
      }

      // 2. POST /api/acl/rules
      if (urlStr.includes('/api/acl/rules') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const newRule: AclRule = {
          id: `acl-${Date.now()}`,
          priority: body.priority || 100,
          source_cidr: body.source_cidr || '0.0.0.0/0',
          destination_cidr: body.destination_cidr || '0.0.0.0/0',
          protocol: body.protocol || 'ALL',
          port_start: body.port_start || 0,
          port_end: body.port_end || 65535,
          action: body.action || 'ACCEPT',
          description: body.description || '',
          enabled: body.enabled ?? true
        };
        rulesState.push(newRule);
        return jsonResponse({ rule: newRule, epoch: 4 }, 201);
      }

      // 3. PUT /api/acl/rules/:id
      if (urlStr.includes('/api/acl/rules/') && method === 'PUT') {
        const id = urlStr.split('/api/acl/rules/')[1];
        const body = JSON.parse(String(init?.body || '{}'));
        const idx = rulesState.findIndex((r) => r.id === id);
        if (idx >= 0) {
          rulesState[idx] = { ...rulesState[idx], ...body };
          return jsonResponse({ rule: rulesState[idx], epoch: 4 });
        }
        return jsonResponse({ error: 'not found' }, 404);
      }

      // 4. DELETE /api/acl/rules/:id
      if (urlStr.includes('/api/acl/rules/') && method === 'DELETE') {
        const id = urlStr.split('/api/acl/rules/')[1];
        rulesState = rulesState.filter((r) => r.id !== id);
        return jsonResponse({ deleted: id, epoch: 4, policy_is_open: rulesState.length === 0 });
      }

      // 5. GET /api/acl/default-policy
      if (urlStr.includes('/api/acl/default-policy') && method === 'GET') {
        const payload: AclDefaultPolicyResponse = {
          organization_id: 'org-test',
          organization_name: 'Test Org',
          default_policy: defaultPolicyState as any
        };
        return jsonResponse(payload);
      }

      // 6. PUT /api/acl/default-policy
      if (urlStr.includes('/api/acl/default-policy') && method === 'PUT') {
        const body = JSON.parse(String(init?.body || '{}'));
        defaultPolicyState = body.default_policy || 'deny';
        return jsonResponse({
          organization_id: 'org-test',
          default_policy: defaultPolicyState,
          epoch: 5
        });
      }

      if (urlStr.endsWith('/api/groups')) return jsonResponse({ groups });

      // 7. GET /api/nodes
      if (urlStr.includes('/api/nodes')) {
        return jsonResponse({ nodes: mockNodes, total: mockNodes.length });
      }

      // 8. GET /api/acl/compiled/
      if (urlStr.includes('/api/acl/compiled/')) {
        return jsonResponse(mockCompiledPolicy);
      }

      // What a change would do: whatever the test says the server answers.
      if (urlStr.endsWith('/api/acl/impact') && method === 'POST') {
        impactAsked.push(JSON.parse(String(init?.body || '{}')));
        return jsonResponse(impactAnswer);
      }

      // 9. POST /api/acl/simulate
      if (urlStr.includes('/api/acl/simulate') && method === 'POST') {
        return jsonResponse({
          verdict: 'DROP',
          matched_rule: rulesState[1],
          reason: 'Matched rule #90: DROP UDP',
          packet: { source_ip: '100.64.20.1', destination_ip: '8.8.8.8', protocol: 'UDP', port: 53 }
        });
      }

      return jsonResponse({ error: 'unhandled test endpoint' }, 404);
    });
  }

  it('1. Renders ACL rules matrix, stats, zero-trust enforcement status and passes axe a11y', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const { container } = renderAcls();

    await waitFor(() => {
      expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument();
      expect(screen.getByText('100.64.20.0/24')).toBeInTheDocument();
    });

    // Check stats and badges
    expect(screen.getByRole('cell', { name: '50' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '90' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: /^Access rules$/i })).toBeInTheDocument();
    expect(screen.getAllByText(/^Access rules$/i).length).toBeGreaterThan(0);

    // What no rule covers is the last row, because it is decided last.
    const rows = screen.getAllByRole('row');
    expect(rows[rows.length - 1]).toHaveTextContent('Default rule');

    // Verify zero axe violations
    await expectNoAxeViolations(container);
  });

  it('2. Filters rules list via search input and action filter', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => {
      expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument();
      expect(screen.getByText('100.64.20.0/24')).toBeInTheDocument();
    });

    const searchInput = screen.getByLabelText(/search rules/i, { selector: 'input, textarea, select' });
    await user.type(searchInput, 'external');

    // Rule 1 should be filtered out, Rule 2 remains
    expect(screen.queryByText('100.64.10.0/24')).not.toBeInTheDocument();
    expect(screen.getByText('100.64.20.0/24')).toBeInTheDocument();
  });

  it('3. Opens Add Rule Dialog, creates a new zero-trust rule, and passes axe-core', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAcls();

    await waitFor(() => {
      expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument();
    });

    const addBtn = screen.getByTestId('add-rule-button');
    await user.click(addBtn);

    // Modal should be open
    await waitFor(() => {
      expect(screen.getByTestId('save-rule-button')).toBeInTheDocument();
    });

    // Check modal accessibility
    await expectNoAxeViolations(container);

    // Nothing is chosen for the person: a rule for nobody is refused with a reason.
    await user.click(screen.getByTestId('save-rule-button'));
    expect(await screen.findByText(/Choose the traffic source and destination/)).toBeInTheDocument();

    await choose(user, 'Source', 'HQ Core Gateway');
    await choose(user, 'Destination', 'Branch Edge 2');
    await choose(user, 'Service', 'Remote terminal (SSH)');
    await pressWhenReady(user, () => screen.getByTestId('save-rule-button'));

    // Modal should close
    await waitFor(() => {
      expect(screen.queryByTestId('save-rule-button')).not.toBeInTheDocument();
    });
    expect(rulesState.at(-1)).toMatchObject({
      source_cidr: '100.64.10.1/32',
      destination_cidr: '100.64.10.2/32',
      protocol: 'TCP',
      port_start: 22,
      port_end: 22,
      action: 'ACCEPT',
      description: 'HQ Core Gateway may reach Branch Edge 2: Remote terminal (SSH)'
    });
  });

  it('4. Toggles Organization Default Policy via confirmation dialog', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => {
      expect(screen.getByTestId('toggle-default-policy-button')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('toggle-default-policy-button'));

    // Confirm dialog should open
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Allow' })).toBeInTheDocument();
    });

    // Confirm change
    await pressWhenReady(user, () => screen.getByRole('button', { name: 'Allow' }));

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument();
    });
  });

  it('5. Opens Policy Preview & Packet Simulator, evaluates packet, and checks axe-core', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAcls();

    await waitFor(() => {
      expect(screen.getByTestId('preview-simulator-button')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('preview-simulator-button'));

    // Preview modal opens
    await waitFor(() => {
      expect(screen.getByText(/^Device rules$/)).toBeInTheDocument();
    });

    // Switch to simulator tab
    await user.click(screen.getByText(/^Packet test$/));

    await waitFor(() => {
      expect(screen.getByTestId('simulate-packet-submit')).toBeInTheDocument();
    });

    // Check accessibility with dialog open
    await expectNoAxeViolations(container);

    // Run simulation
    await user.click(screen.getByTestId('simulate-packet-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('simulation-result-card')).toBeInTheDocument();
      expect(screen.getByText(/Packet blocked/i)).toBeInTheDocument();
    });
  });

  it('5b. Says why in words, and sends no packet with a port that does not exist', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await user.click(await screen.findByTestId('preview-simulator-button'));
    await user.click(await screen.findByText(/^Packet test$/));
    const port = await screen.findByRole('spinbutton', { name: /Destination port/ });
    const send = screen.getByTestId('simulate-packet-submit');

    await user.clear(port);
    expect(send).toBeDisabled();
    await user.type(port, '99999');
    expect(send).toBeDisabled();
    expect(screen.getByText('The port is a number from 1 to 65535.')).toBeInTheDocument();

    await user.clear(port);
    await user.type(port, '53');
    await user.click(send);
    expect(await screen.findByText(/Decided by the rule with priority 90/)).toBeInTheDocument();
    expect(screen.queryByText(/Matched rule/)).not.toBeInTheDocument();
  });

  it('6. Deletes rule with confirmation dialog and handles empty permissive mesh state', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => {
      expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument();
    });

    // Click delete on rule 1
    const deleteBtn = screen.getByRole('button', { name: /delete rule: Allow HTTPS traffic/i });
    await user.click(deleteBtn);

    // Confirm dialog opens
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Delete rule' })).toBeInTheDocument();
    });

    await pressWhenReady(user, () => screen.getByRole('button', { name: 'Delete rule' }));

    await waitFor(() => {
      expect(screen.queryByText('100.64.10.0/24')).not.toBeInTheDocument();
    });
  });
  it('7. Lists the policy tests and runs them on demand', async () => {
    policyTestsState = [{ ...failure, id: 'apt-1', expect: 'ACCEPT' }];
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAcls();

    const card = await screen.findByTestId('policy-tests-card');
    await waitFor(() => expect(card).toHaveTextContent('100.64.10.1'));
    expect(card).toHaveTextContent('100.64.10.2');
    expect(card).toHaveTextContent('ops SSH');

    await user.click(screen.getByTestId('run-policy-tests'));
    expect(await screen.findByTestId('policy-tests-run-result')).toHaveTextContent('1 of 1 tests passed');
    await expectNoAxeViolations(container);
  });

  it('8. A rule save refused by the policy tests lists the failing tests and keeps the dialog open', async () => {
    refuseRuleSaves = true;
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
    await user.click(screen.getByTestId('add-rule-button'));
    await screen.findByTestId('save-rule-button');
    await choose(user, 'Source', 'All devices');
    await choose(user, 'Destination', 'Branch Edge 2');
    await pressWhenReady(user, () => screen.getByTestId('save-rule-button'));

    const list = await screen.findByTestId('policy-test-failures');
    expect(list).toHaveTextContent('100.64.10.1');
    expect(list).toHaveTextContent('100.64.10.2');
    // The verdicts read as words, not raw ACCEPT/DROP tokens.
    expect(list).toHaveTextContent('should be allowed, would become blocked');
    expect(screen.getByTestId('save-rule-button')).toBeInTheDocument();
  });

  it('9. Saves the simulated packet as a policy test expecting the verdict seen', async () => {
    const fetchMock = setupFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
    await user.click(screen.getByTestId('preview-simulator-button'));
    await user.click(await screen.findByText(/^Packet test$/));
    await user.click(await screen.findByTestId('simulate-packet-submit'));
    await screen.findByTestId('simulation-result-card');

    await user.click(screen.getByTestId('save-as-policy-test'));
    await waitFor(() => expect(policyTestsState.length).toBe(1));
    // The packet the server says it evaluated, with the verdict it gave: the mock answers for
    // 100.64.20.1 -> 8.8.8.8 UDP 53, not for what the form held.
    expect(policyTestsState[0]).toMatchObject({
      source_ip: '100.64.20.1',
      destination_ip: '8.8.8.8',
      protocol: 'UDP',
      port: 53,
      expect: 'DROP'
    });
  });

  it('9b. Says why a test about an address that is not in use is not saved', async () => {
    const base = setupFetchMock();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) =>
        String(url).endsWith('/api/acl/tests') && init?.method === 'POST'
          ? jsonResponse({ error: 'x', code: 'no_such_address' }, 400)
          : base(url, init)
      )
    );
    const user = userEvent.setup();
    renderAcls();
    await user.click(await screen.findByTestId('preview-simulator-button'));
    await user.click(await screen.findByText(/^Packet test$/));
    expect(await screen.findByText(/Devices in hidden segments are evaluated only for/)).toBeInTheDocument();
    await user.click(screen.getByTestId('simulate-packet-submit'));
    await user.click(await screen.findByTestId('save-as-policy-test'));
    expect(await screen.findByText(/one of the addresses belongs to no device you can see/)).toBeInTheDocument();
  });

  it('10. A failed default-policy change says so inline and never opens a native alert', async () => {
    const base = setupFetchMock();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/api/acl/default-policy') && init?.method === 'PUT') {
          return jsonResponse({ error: 'database unavailable' }, 500);
        }
        return base(url, init);
      })
    );
    const alertSpy = vi.fn();
    vi.stubGlobal('alert', alertSpy);
    const user = userEvent.setup();
    renderAcls();

    await user.click(await screen.findByTestId('toggle-default-policy-button'));
    await pressWhenReady(user, () => screen.getByRole('button', { name: 'Allow' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't change the default rule. Try again. Server error. Try again shortly."
    );
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('11. A destination of 0.0.0.0/0 reads as Any address, not as a bare CIDR', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    renderAcls();

    await waitFor(() => expect(screen.getByText('100.64.20.0/24')).toBeInTheDocument());
    expect(screen.getByText('Any address')).toBeInTheDocument();
    expect(screen.queryByText('0.0.0.0/0')).not.toBeInTheDocument();
  });

  it('12. Italian shows the rule status and the table caption from the acl namespace', async () => {
    await i18n.changeLanguage('it');
    try {
      vi.stubGlobal('fetch', setupFetchMock());
      renderAcls();

      await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
      expect(screen.getAllByText('Consenti').length).toBeGreaterThan(0);
      expect(screen.queryByText('Allow')).not.toBeInTheDocument();
      expect(screen.getByRole('table', { name: 'Regole di accesso' })).toBeInTheDocument();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('13. A network administrator reads the rules but cannot add, edit, delete or change the default policy', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    renderAcls(['/acls'], 'network_admin');

    await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
    expect(screen.queryByTestId('add-rule-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('toggle-default-policy-button')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete rule/i })).not.toBeInTheDocument();
  });

  it('14. A rule between two devices reads by their names, and says which rules are switched off', async () => {
    rulesState = [
      {
        ...mockRules[0]!,
        source_cidr: '100.64.10.1/32',
        destination_cidr: '100.64.10.2/32',
        port_start: 445,
        port_end: 445
      },
      { ...mockRules[1]!, enabled: false }
    ];
    vi.stubGlobal('fetch', setupFetchMock());
    renderAcls();

    const table = await screen.findByRole('table', { name: 'Access rules' });
    await waitFor(() => expect(table).toHaveTextContent('HQ Core Gateway'));
    expect(table).toHaveTextContent('Branch Edge 2');
    expect(table).toHaveTextContent('Shared folders (SMB)');
    expect(screen.getByText('1 more is turned off')).toBeInTheDocument();
  });

  it('14b. Offers to block the traffic without a rule only when that changes something', async () => {
    defaultPolicyState = 'open';
    rulesState = [{ ...mockRules[0]!, action: 'ACCEPT', enabled: true }];
    vi.stubGlobal('fetch', setupFetchMock());
    const { unmount } = renderAcls();
    // An allowing rule is on, so the rest is blocked already.
    await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
    expect(screen.queryByTestId('toggle-default-policy-button')).not.toBeInTheDocument();
    unmount();

    // The same rule switched off leaves the network open: the way to close it is back.
    rulesState = [{ ...mockRules[0]!, action: 'ACCEPT', enabled: false }];
    renderAcls();
    expect(await screen.findByText(/^Open network$/)).toBeInTheDocument();
    expect(screen.getByTestId('toggle-default-policy-button')).toHaveTextContent('Set to Block');
  });

  it('15. Shows who a new rule would cut off, by name, and says so on the save button', async () => {
    rulesState = [];
    defaultPolicyState = 'open';
    impactAnswer = impactOf([cutPair(mockNodes[1]!, mockNodes[0]!)]);
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    expect(await screen.findByText(/^Open network$/)).toBeInTheDocument();
    await user.click(screen.getByTestId('add-rule-button'));
    expect(await screen.findByTestId('acl-impact')).toHaveTextContent('Fill in the rule');
    expect(impactAsked).toEqual([]);

    await choose(user, 'Source', 'HQ Core Gateway');
    await choose(user, 'Destination', 'Branch Edge 2');
    const panel = screen.getByTestId('acl-impact');
    await waitFor(() => expect(panel).toHaveTextContent('1 connection between devices would be cut'));
    expect(panel).toHaveTextContent('Branch Edge 2toHQ Core Gatewayblocked');
    expect(screen.getByTestId('save-rule-button')).toHaveTextContent('Save and cut 1 connection');
    expect(impactAsked.at(-1)).toMatchObject({
      create: [{ source_cidr: '100.64.10.1/32', destination_cidr: '100.64.10.2/32', action: 'ACCEPT' }]
    });
    // The first allow rule closes the network: the way to close one device is offered there.
    await user.click(screen.getByRole('button', { name: 'Protect one device instead' }));
    expect(await screen.findByTestId('protect-save')).toBeInTheDocument();
  });

  it('16. Protects one device in one save, and keeps the rest of an open network open', async () => {
    rulesState = [];
    defaultPolicyState = 'open';
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAcls();

    await user.click(await screen.findByTestId('protect-device-button'));
    expect(await screen.findByTestId('protect-save')).toBeDisabled();
    await choose(user, 'Device to protect', 'HQ Core Gateway');
    expect(screen.getByText(/Nobody chosen/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Branch Edge 2' }));
    await user.click(screen.getByRole('checkbox', { name: 'Everything' }));
    expect(screen.getByText('Choose at least one service.')).toBeInTheDocument();
    expect(screen.getByTestId('protect-save')).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'Shared folders (SMB)' }));
    await expectNoAxeViolations(container);

    await waitFor(() => expect(screen.getByTestId('protect-save')).toBeEnabled());
    await user.click(screen.getByTestId('protect-save'));
    await waitFor(() => expect(screen.queryByTestId('protect-save')).not.toBeInTheDocument());
    expect(batches).toHaveLength(1);
    expect(batches[0]!.rules.map((r) => [r.action, r.source_cidr, r.destination_cidr, r.port_end])).toEqual([
      ['ACCEPT', '100.64.10.2/32', '100.64.10.1/32', 445],
      ['DROP', '100.64.0.0/10', '100.64.10.1/32', 65535],
      ['ACCEPT', '100.64.0.0/10', '100.64.0.0/10', 65535]
    ]);
  });

  it('17. An address that is not one is refused before it is sent', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await waitFor(() => expect(screen.getByText('100.64.10.0/24')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /edit rule: Allow HTTPS/i }));
    const address = await screen.findByLabelText(/Address \(Source\)/, { selector: 'input, textarea, select' });
    expect(address).toHaveValue('100.64.10.0/24');
    await user.clear(address);
    await user.type(address, '100.64.10.300');
    await user.click(screen.getByTestId('save-rule-button'));
    expect(await screen.findByText(/An address is not valid/)).toBeInTheDocument();
    expect(rulesState[0]!.source_cidr).toBe('100.64.10.0/24');
  });

  it("18. A platform administrator does not take another organization's rule for the network's own", async () => {
    rulesState = [{ ...mockRules[0]!, action: 'ACCEPT', organization_id: 'org-elsewhere' }];
    defaultPolicyState = 'open';
    vi.stubGlobal('fetch', setupFetchMock());
    renderAcls(['/acls'], 'super-admin');
    expect(await screen.findByText(/^Open network$/)).toBeInTheDocument();
    expect(await screen.findByText('Another organization')).toBeInTheDocument();
  });

  it('19. Holds the save back until the effect is known, and names what opens beside what is cut', async () => {
    let answer: () => void = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    const cut = impactOf([cutPair(mockNodes[1]!, mockNodes[0]!)]);
    if (cut.computed) impactAnswer = { ...cut, every_organization: true, summary: { ...cut.summary, gaining: 2 } };
    const server = setupFetchMock();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/acl/impact')) await held;
        return server(url, init);
      })
    );
    const user = userEvent.setup();
    renderAcls();
    await user.click(await screen.findByTestId('add-rule-button'));
    await choose(user, 'Source', 'HQ Core Gateway');
    await choose(user, 'Destination', 'Branch Edge 2');
    expect(screen.getByTestId('save-rule-button')).toBeDisabled();
    answer();
    await waitFor(() => expect(screen.getByTestId('save-rule-button')).toBeEnabled());
    const panel = screen.getByTestId('acl-impact');
    expect(panel).toHaveTextContent('1 connection between devices would be cut or narrowed. 2 connections');
    expect(panel).toHaveTextContent('applies to every organization');
  });

  it('20. Renews the words written for a rule that now does something else', async () => {
    rulesState = [{ ...mockRules[0]!, protocol: 'TCP', port_start: 8080, port_end: 8080 }];
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();
    await user.click(await screen.findByRole('button', { name: /edit rule: Allow HTTPS/i }));
    await choose(user, 'Traffic type', 'ICMP');
    await pressWhenReady(user, () => screen.getByTestId('save-rule-button'));
    await waitFor(() => expect(rulesState[0]).toMatchObject({ protocol: 'ICMP', port_start: 0, port_end: 65535 }));
    expect(rulesState[0]!.description).toMatch(/ping/i);
  });

  it('21. Writes a rule for a group, and reads the groups by their names', async () => {
    groups = [{ id: 'agr-1', name: 'Family' }];
    rulesState = [
      { ...mockRules[0]!, source_cidr: '100.64.0.0/32', source_group_id: 'agr-1', source_group: groups[0] },
      mockRules[1]!
    ];
    const server = setupFetchMock();
    vi.stubGlobal('fetch', server);
    const user = userEvent.setup();
    renderAcls();
    const table = await screen.findByRole('table', { name: 'Access rules' });
    expect(table).toHaveTextContent('Group Family');
    expect(table).not.toHaveTextContent('100.64.0.0/32');

    await user.click(screen.getByTestId('add-rule-button'));
    await choose(user, 'Source', 'Group Family');
    await choose(user, 'Destination', 'HQ Core Gateway');
    await pressWhenReady(user, () => screen.getByTestId('save-rule-button'));
    await waitFor(() => expect(screen.queryByTestId('save-rule-button')).not.toBeInTheDocument());
    const created = server.mock.calls.find(([url, init]) => /\/acl\/rules$/.test(url) && init?.method === 'POST');
    const body = JSON.parse(String(created?.[1]?.body));
    expect(body).toMatchObject({ source_group_id: 'agr-1', destination_cidr: '100.64.10.1/32' });
    expect(body).not.toHaveProperty('source_cidr');
    expect(JSON.stringify(impactAsked.at(-1))).toContain('"source_group_id":"agr-1"');
  });

  it('5c. Shows the rules of a device in the words of the list, not ACCEPT, DROP and ALL', async () => {
    const [rule] = mockCompiledPolicy.outbound_rules;
    const before = mockCompiledPolicy.outbound_rules;
    mockCompiledPolicy.outbound_rules = [
      { ...rule!, protocol: 'ALL', port_ranges: [{ start: 0, end: 65535 }], action: 'DROP' }
    ];
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAcls();

    await user.click(await screen.findByTestId('preview-simulator-button'));
    await user.click(await screen.findByRole('combobox', { name: /Choose the device/ }));
    await user.click((await screen.findAllByRole('option'))[0]!);

    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText('Block')).toBeInTheDocument();
    expect(within(dialog).getByText('Allow')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('Everything');
    expect(dialog).not.toHaveTextContent(/ACCEPT|DROP|\bALL\b/);
    mockCompiledPolicy.outbound_rules = before;
  });

  it('Keeps its title while the server does not answer, and when it answers with an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined))
    );
    const { unmount } = renderAcls();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Access rules');
    unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'down' }, 500))
    );
    renderAcls();
    expect((await screen.findAllByRole('button', { name: 'Try again' })).length).toBe(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Access rules');
  });
});
