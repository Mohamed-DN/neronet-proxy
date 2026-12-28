import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import AuditRoute from './AuditRoute';
import AuthContext, { type AuthValue } from '../../context/AuthContext';
import { ShellProvider } from '../shell';
import { createQueryClient } from '../../services/queries/client';
import type { AuditCheckpoint, AuditEvent, AuditVerificationResult, SiemDestination } from '../../services/types';
import i18n from '../../i18n';

const mockEvents: AuditEvent[] = [
  {
    id: 'audit-1',
    sequence_num: 1,
    prev_hash: '0000000000000000000000000000000000000000000000000000000000000000',
    entry_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    event_type: 'NODE_CREATE',
    severity: 'info',
    actor_username: 'admin',
    target_id: 'node-rome-1',
    message: 'Sovereign node enrolled successfully',
    ip_address: '10.0.0.1',
    details: { node_id: 'node-rome-1', country: 'IT' },
    created_at: '2026-09-24T08:00:00.000Z'
  },
  {
    id: 'audit-2',
    sequence_num: 2,
    prev_hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    entry_hash: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    event_type: 'ACL_RULE_CREATED',
    severity: 'warn',
    actor_username: 'secops',
    target_id: 'acl-rule-100',
    message: 'Zero-Trust default deny rule created',
    ip_address: '10.0.0.2',
    details: { rule_id: 'acl-rule-100', action: 'DROP' },
    created_at: '2026-09-24T08:05:00.000Z'
  }
];

const mockVerification: AuditVerificationResult = {
  valid: true,
  integrity_profile: 'canonical-v2',
  legacy_canonical_events: 0,
  canonical_v2_events: 2,
  events_count: 2,
  first_sequence: 1,
  last_sequence: 2,
  timestamp: '2026-09-24T08:10:00.000Z'
};

const mockCheckpoints: AuditCheckpoint[] = [
  {
    id: 'cp-1',
    last_sequence_num: 2,
    checkpoint_hash: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    signature: '3045022100abcd...ed25519sig',
    public_key: 'base64pubkey...',
    created_at: '2026-09-24T08:15:00.000Z'
  }
];

const mockSiemTargets: SiemDestination[] = [
  {
    id: 'siem-1',
    name: 'Corporate Splunk Collector',
    protocol: 'udp',
    endpoint: '10.10.0.50:514',
    format: 'rfc5424',
    enabled: true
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

function authAs(role: string): AuthValue {
  return {
    user: { id: `usr-${role}`, username: role, role },
    role,
    token: null,
    loading: false,
    isAuthenticated: true,
    switchRole: () => {},
    login: async () => ({ id: `usr-${role}`, username: role, role }),
    loginFromShared: async () => ({ id: `usr-${role}`, username: role, role }),
    loginWithPasskey: async () => ({ id: `usr-${role}`, username: role, role }),
    completeMfaSignIn: async () => ({ id: `usr-${role}`, username: role, role }),
    logout: async () => {},
    refreshUser: async () => {}
  };
}

function renderAudit(initialEntries = ['/audit'], role = 'super-admin') {
  const queryClient = createQueryClient();
  queryClient.setDefaultOptions({
    queries: { retry: false, refetchOnWindowFocus: false }
  });

  return renderUI(
    <AuthContext.Provider value={authAs(role)}>
      <QueryClientProvider client={queryClient}>
        <ShellProvider>
          <MemoryRouter initialEntries={initialEntries}>
            <Routes>
              <Route path="/audit" element={<AuditRoute />} />
            </Routes>
          </MemoryRouter>
        </ShellProvider>
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}

describe('WP-408: AuditRoute (Tamper-Evident HMAC Ledger & SIEM Exporter UI)', () => {
  let eventsState: AuditEvent[] = [];
  let siemState: SiemDestination[] = [];
  let checkpointsState: AuditCheckpoint[] = [];
  let verificationState: AuditVerificationResult & Record<string, unknown>;

  beforeEach(() => {
    eventsState = [...mockEvents];
    siemState = [...mockSiemTargets];
    checkpointsState = [...mockCheckpoints];
    verificationState = { ...mockVerification };
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    void i18n.changeLanguage('en');
  });

  function setupFetchMock() {
    return vi.fn(async (url: string, init?: RequestInit) => {
      const urlStr = String(url);
      const method = init?.method || 'GET';

      // 1. GET /api/audit/events or /api/audit/logs
      if (urlStr.includes('/api/audit/events') || urlStr.includes('/api/audit/logs')) {
        return jsonResponse({ audit_logs: eventsState, total: eventsState.length });
      }

      // 2. GET /api/audit/verify
      if (urlStr.includes('/api/audit/verify')) {
        return jsonResponse({ verification: verificationState });
      }

      // 3. GET /api/audit/checkpoints
      if (urlStr.includes('/api/audit/checkpoints') && method === 'GET') {
        return jsonResponse({ checkpoints: checkpointsState, public_key: 'testpubkey' });
      }

      // 4. POST /api/audit/checkpoints
      if (urlStr.includes('/api/audit/checkpoints') && method === 'POST') {
        const newCp: AuditCheckpoint = {
          id: `cp-${Date.now()}`,
          last_sequence_num: 2,
          checkpoint_hash: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
          signature: 'newsigned25519',
          created_at: new Date().toISOString()
        };
        checkpointsState.push(newCp);
        return jsonResponse({ checkpoint: newCp }, 201);
      }

      // 5. GET /api/audit/siem
      if (urlStr.includes('/api/audit/siem') && method === 'GET') {
        return jsonResponse({ destinations: siemState });
      }

      // 6. POST /api/audit/siem
      if (urlStr.includes('/api/audit/siem') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}'));
        const newDest: SiemDestination = {
          id: `siem-${Date.now()}`,
          name: body.name,
          protocol: body.protocol,
          endpoint: body.endpoint,
          format: body.format || 'rfc5424',
          enabled: true
        };
        siemState.push(newDest);
        return jsonResponse({ destination: newDest }, 201);
      }

      // 7. DELETE /api/audit/siem/:id
      if (urlStr.includes('/api/audit/siem/') && method === 'DELETE') {
        const id = urlStr.split('/api/audit/siem/')[1];
        siemState = siemState.filter((d) => d.id !== id);
        return jsonResponse({ success: true, deleted: id });
      }

      return jsonResponse({ error: 'unhandled test endpoint' }, 404);
    });
  }

  it('1. Renders audit events table, cryptographic stats, and passes axe-core accessibility', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const { container } = renderAudit();

    await waitFor(() => {
      expect(screen.getByText('Device added')).toBeInTheDocument();
      expect(screen.getByText('Access rule created')).toBeInTheDocument();
    });

    // Check sequences and badges
    expect(screen.getByText('#1')).toBeInTheDocument();
    expect(screen.getByText('#2')).toBeInTheDocument();
    // In words; the server's own sentence, which is English, stands in the details.
    expect(screen.queryByText('NODE_CREATE')).not.toBeInTheDocument();
    expect(screen.queryByText('Sovereign node enrolled successfully')).not.toBeInTheDocument();
    // In its column, and under the event for a phone, where the column is left out.
    expect(screen.getAllByText('Warning').length).toBeGreaterThan(0);

    // Verify zero axe violations
    await expectNoAxeViolations(container);
  });

  it('2. Filters audit logs via search term and severity selector', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAudit();

    await waitFor(() => {
      expect(screen.getByText('Device added')).toBeInTheDocument();
    });

    const searchInput = screen.getByLabelText(/Search audit log events/i);
    await user.type(searchInput, 'enrolled');

    expect(screen.getByText('Device added')).toBeInTheDocument();
    expect(screen.queryByText('Access rule created')).not.toBeInTheDocument();
  });

  it('3. Opens Cryptographic Chain Verification modal and passes axe-core', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAudit();

    await waitFor(() => {
      expect(screen.getByTestId('verify-chain-button')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('verify-chain-button'));

    // Modal should be open
    await waitFor(() => {
      expect(screen.getByTestId('verification-pass-card')).toBeInTheDocument();
      expect(screen.getByText(/Log intact: no changes found/i)).toBeInTheDocument();
    });
    expect(screen.getByTestId('verification-pass-card')).not.toHaveTextContent('Attributed to an organization:');
    expect(screen.getByTestId('verification-pass-card')).not.toHaveTextContent('Global or unattributed events:');
    expect(screen.getByTestId('verification-pass-card')).toHaveTextContent(
      'Organization attribution is unavailable or incomplete in this server report.'
    );

    // Check accessibility with modal open
    await expectNoAxeViolations(container);
  });

  it.each([
    ['en', 'Older entries do not protect every field', 'Partly verified'],
    ['it', 'Le voci precedenti non proteggono tutti i campi', 'Verifica parziale']
  ])('explains partial integrity coverage in %s without a full pass', async (language, explanation, status) => {
    await i18n.changeLanguage(language);
    verificationState = {
      ...mockVerification,
      integrity_profile: 'legacy-partial',
      legacy_canonical_events: 1,
      canonical_v2_events: 1,
      prefix_events_verified: 2
    };
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    expect(await screen.findByText(status)).toBeInTheDocument();
    await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));

    const card = await screen.findByTestId('verification-partial-card');
    expect(card).toHaveTextContent(explanation);
    expect(card).toHaveClass('border-warning/40');
    expect(card).toHaveTextContent(language === 'en' ? 'Older-format events: 1' : 'Eventi nel formato precedente: 1');
    expect(card).toHaveTextContent(
      language === 'en' ? 'Events without signed scope: 1' : 'Eventi senza ambito firmato: 1'
    );
    expect(screen.queryByTestId('verification-pass-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('verification-tamper-card')).not.toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });

  it.each(['en', 'it'])(
    'separates verified v3 content from actual organization attribution in %s',
    async (language) => {
      await i18n.changeLanguage(language);
      verificationState = {
        ...mockVerification,
        integrity_profile: 'canonical-v3',
        canonical_v2_events: 1,
        canonical_v3_events: 1,
        organization_attributed_events: 1,
        unattributed_events: 1,
        highest_canonical_version: 3
      };
      vi.stubGlobal('fetch', setupFetchMock());
      renderAudit();
      expect(await screen.findByText(language === 'en' ? 'Intact' : 'Integro')).toBeInTheDocument();
      await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));
      const card = await screen.findByTestId('verification-pass-card');
      expect(card).toHaveTextContent(
        language === 'en' ? 'Events with signed scope: 1' : 'Eventi con ambito firmato: 1'
      );
      expect(card).toHaveTextContent(
        language === 'en' ? 'Attributed to an organization: 1' : "Attribuiti a un'organizzazione: 1"
      );
      expect(card).toHaveTextContent(
        language === 'en' ? 'Global or unattributed events: 1' : 'Eventi globali o non attribuiti: 1'
      );
      expect(screen.queryByTestId('verification-unknown-card')).not.toBeInTheDocument();
      await expectNoAxeViolations(document.body);
    }
  );

  it('does not claim full coverage when an older server omits the coverage profile', async () => {
    delete verificationState.integrity_profile;
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    expect(await screen.findByText('Cannot be verified')).toBeInTheDocument();
    await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));
    expect(await screen.findByTestId('verification-unknown-card')).toHaveTextContent(
      'does not say which fields are protected'
    );
    expect(screen.queryByTestId('verification-pass-card')).not.toBeInTheDocument();
  });

  it('reports an empty ledger without claiming a verification pass', async () => {
    verificationState = { valid: true, integrity_profile: 'empty', events_count: 0 };
    eventsState = [];
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    expect(await screen.findByText('Empty')).toBeInTheDocument();
    await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));
    expect(await screen.findByTestId('verification-empty-card')).toHaveTextContent('The log is empty');
    expect(screen.queryByTestId('verification-pass-card')).not.toBeInTheDocument();
  });

  it('exports the complete partial-coverage report without a fabricated compliance seal', async () => {
    verificationState = {
      ...mockVerification,
      integrity_profile: 'legacy-partial',
      legacy_canonical_events: 1,
      canonical_v2_events: 1,
      prefix_events_verified: 2
    };
    vi.stubGlobal('fetch', setupFetchMock());
    let exported: Blob | undefined;
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn((blob: Blob) => {
          exported = blob;
          return 'blob:audit-test';
        })
      })
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderAudit();
    expect(await screen.findByText('Partly verified')).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('export-audit-button'));
    await user.click(await screen.findByTestId('export-json-button'));
    expect(exported).toBeInstanceOf(Blob);
    const content = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(exported!);
    });
    const bundle = JSON.parse(content);
    expect(bundle.chain_verification).toEqual(verificationState);
    expect(bundle).not.toHaveProperty('compliance_seal');
  });

  it('writes every text of the CSV export as text', async () => {
    eventsState = ['=1+1', '+1', '-1', '@a', 'say "hi"', 'plain = name'].map((name, i) => ({
      ...(mockEvents[0] as AuditEvent),
      id: `audit-${i}`,
      actor_username: name,
      target_id: name,
      message: name
    }));
    vi.stubGlobal('fetch', setupFetchMock());
    let parts: BlobPart[] = [];
    vi.stubGlobal(
      'Blob',
      class extends Blob {
        constructor(content: BlobPart[], options?: BlobPropertyBag) {
          super(content, options);
          parts = content;
        }
      }
    );
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:audit-test') }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderAudit();
    const user = userEvent.setup();
    await user.click(await screen.findByTestId('export-audit-button'));
    await user.click(await screen.findByTestId('export-csv-button'));
    const csv = String(parts[0]);
    for (const cell of ["'=1+1", "'+1", "'-1", "'@a", 'say ""hi""', 'plain = name']) {
      expect(csv).toContain(`"info","${cell}","${cell}","${cell}",`);
    }
  });

  it('keeps failed integrity checks in the danger state regardless of profile', async () => {
    verificationState = {
      ...mockVerification,
      valid: false,
      integrity_profile: 'legacy-partial',
      broken_at_sequence: 2
    };
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));
    expect(await screen.findByTestId('verification-tamper-card')).toHaveClass('bg-danger/10');
    expect(screen.queryByTestId('verification-pass-card')).not.toBeInTheDocument();
  });

  it('4. Opens Checkpoints Dialog and creates signed Ed25519 checkpoint', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAudit();

    await waitFor(() => {
      expect(screen.getByTestId('checkpoints-button')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('checkpoints-button'));

    await waitFor(() => {
      expect(screen.getByTestId('create-checkpoint-submit')).toBeInTheDocument();
    });

    await expectNoAxeViolations(container);

    await user.click(screen.getByTestId('create-checkpoint-submit'));

    await waitFor(() => {
      expect(screen.queryByTestId('create-checkpoint-submit')).not.toBeInTheDocument();
    });
  });

  it('5. Manages SIEM forwarding targets (add and delete) with zero axe violations', async () => {
    const fetchMock = setupFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    const { container } = renderAudit();

    await waitFor(() => {
      expect(screen.getByTestId('siem-button')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('siem-button'));

    await waitFor(() => {
      expect(screen.getByText('Corporate Splunk Collector')).toBeInTheDocument();
    });

    await expectNoAxeViolations(container);

    // Add new SIEM forwarder
    const nameInput = screen.getByLabelText(/^name/i);
    const endpointInput = screen.getByLabelText(/Destination address/i);
    await user.type(nameInput, 'Elastic SOC');
    await user.type(endpointInput, '10.20.0.100:5044');
    await user.type(screen.getByLabelText(/your own password/i, { selector: 'input' }), 'my-own-word');

    await user.click(screen.getByTestId('add-siem-submit'));

    await waitFor(() => {
      expect(screen.getByText('Elastic SOC')).toBeInTheDocument();
    });

    // Delete existing target
    const deleteBtn = screen.getByRole('button', { name: /remove destination corporate splunk collector/i });
    await user.click(deleteBtn);
    await user.type(
      within(await screen.findByRole('dialog', { name: /remove this/i })).getByLabelText(/your own password/i, {
        selector: 'input'
      }),
      'my-own-word'
    );
    await user.click(screen.getByRole('button', { name: 'Remove destination' }));

    await waitFor(() => {
      expect(screen.queryByText('Corporate Splunk Collector')).not.toBeInTheDocument();
    });
    const sent = fetchMock.mock.calls
      .filter(([url, init]) => String(url).includes('/api/audit/siem') && init?.method && init.method !== 'GET')
      .map(([, init]) => [init?.method, JSON.parse(String(init?.body)).password]);
    expect(sent).toEqual([
      ['POST', 'my-own-word'],
      ['DELETE', 'my-own-word']
    ]);
  });

  it('5b. Keeps the dialog open and says so when the password is wrong', async () => {
    const answer = setupFetchMock();
    vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes('/api/audit/siem/') && init?.method === 'DELETE'
        ? Promise.resolve(jsonResponse({ error: 'no', code: 'own_password_wrong' }, 400))
        : (answer as typeof fetch)(url, init)
    );
    const user = userEvent.setup();
    renderAudit();
    await user.click(await screen.findByTestId('siem-button'));
    await user.click(await screen.findByRole('button', { name: /remove destination corporate splunk collector/i }));
    const dialog = await screen.findByRole('dialog', { name: /remove this/i });
    await user.type(within(dialog).getByLabelText(/your own password/i, { selector: 'input' }), 'not-mine');
    await user.click(screen.getByRole('button', { name: 'Remove destination' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: /remove this/i })).toBeInTheDocument();
  });

  it('5c. Says how to write an address the server cannot read', async () => {
    const answer = setupFetchMock();
    vi.stubGlobal('fetch', (url: RequestInfo | URL, init?: RequestInit) =>
      String(url).includes('/api/audit/siem') && init?.method === 'POST'
        ? Promise.resolve(jsonResponse({ error: 'no', code: 'unreadable_address' }, 400))
        : (answer as typeof fetch)(url, init)
    );
    const user = userEvent.setup();
    renderAudit();
    await user.click(await screen.findByTestId('siem-button'));
    await user.type(screen.getByLabelText(/^name/i), 'Elastic');
    await user.type(screen.getByLabelText(/Destination address/i), 'fd00::5:514');
    await user.click(screen.getByTestId('add-siem-submit'));
    expect(await screen.findByText(/Invalid address/)).toBeInTheDocument();
  });

  it('6. Inspects individual audit event details including full HMAC hashes and metadata', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    const { container } = renderAudit();

    await waitFor(() => {
      expect(screen.getByTestId('inspect-event-1')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('inspect-event-1'));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /event no. 1/i })).toBeInTheDocument();
      expect(screen.getByText('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')).toBeInTheDocument();
    });

    await expectNoAxeViolations(container);
  });
  it('6b. Names an entry by its type and time when the server sends no number', async () => {
    const fetchMock = setupFetchMock();
    const plain = mockEvents.map(({ sequence_num: _n, prev_hash: _p, entry_hash: _h, ...event }) => event);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) =>
        /\/api\/audit(\/events)?(\?|$)/.test(url) || url.includes('/audit-events')
          ? new Response(JSON.stringify({ events: plain }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          : fetchMock(url, init)
      )
    );
    const user = userEvent.setup();
    renderAudit(['/audit'], 'user');
    const inspect = await screen.findByRole('button', { name: /^Show details of event Device added, / });
    expect(screen.queryByRole('columnheader', { name: 'No.' })).not.toBeInTheDocument();
    await user.type(screen.getByRole('textbox'), 'undefined');
    expect(screen.queryByText('Device added')).not.toBeInTheDocument();
    await user.clear(screen.getByRole('textbox'));
    await user.click(screen.getByRole('button', { name: inspect.getAttribute('aria-label')! }));
    expect(await screen.findByRole('heading', { name: /^Details of event Device added, / })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('undefined');
  });

  it('6c. Says nothing of numbers when the server sends none', async () => {
    eventsState = mockEvents.map(({ sequence_num: _n, prev_hash: _p, entry_hash: _h, ...event }) => event);
    verificationState = { valid: true, integrity_profile: 'canonical-v3' };
    checkpointsState = [{ id: 'x', signature: 'sig', created_at: '2026-09-24T08:15:00.000Z' }];
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    await screen.findAllByText('Device added');
    await userEvent.click(screen.getByTestId('verify-chain-button'));
    const card = await screen.findByTestId('verification-pass-card');
    expect(card).not.toHaveTextContent(/\d/);
  });

  it('7. Shows an ordinary user their events without the platform-admin panels', async () => {
    const fetchMock = setupFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    renderAudit(['/audit'], 'user');

    await waitFor(() => {
      expect(screen.getByText('Device added')).toBeInTheDocument();
    });

    expect(screen.queryByTestId('verify-chain-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('siem-button')).not.toBeInTheDocument();
    expect(screen.queryByTestId('export-audit-button')).not.toBeInTheDocument();

    const called = fetchMock.mock.calls.map((c: unknown[]) => String(c[0]));
    for (const path of ['/api/audit/verify', '/api/audit/checkpoints', '/api/audit/siem']) {
      expect(called.some((u) => u.includes(path))).toBe(false);
    }
  });

  it('8. The page never calls the log immutable, in English or Italian', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const { unmount } = renderAudit();
    await waitFor(() => expect(screen.getByTestId('verify-chain-button')).toBeInTheDocument());
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Audit log');
    expect(document.body.textContent).not.toMatch(/immutab/i);
    unmount();

    await i18n.changeLanguage('it');
    try {
      renderAudit();
      await waitFor(() => expect(screen.getByTestId('verify-chain-button')).toBeInTheDocument());
      expect(document.body.textContent).not.toMatch(/immutab/i);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('9. A failed checkpoint says so inline and never opens a native alert', async () => {
    const base = setupFetchMock();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes('/api/audit/checkpoints') && init?.method === 'POST') {
          return jsonResponse({ error: 'signing key unavailable' }, 500);
        }
        return base(url, init);
      })
    );
    const alertSpy = vi.fn();
    vi.stubGlobal('alert', alertSpy);
    const user = userEvent.setup();
    renderAudit();

    await user.click(await screen.findByTestId('checkpoints-button'));
    await user.click(await screen.findByTestId('create-checkpoint-submit'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't create the checkpoint. Try again. Server error. Try again shortly."
    );
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it('10. Removing a destination asks first and sends nothing until the person confirms', async () => {
    const fetchMock = setupFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderAudit();

    await user.click(await screen.findByTestId('siem-button'));
    await user.click(await screen.findByRole('button', { name: /remove destination corporate splunk collector/i }));

    expect(await screen.findByText('Remove this destination?')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([u, i]) => String(u).includes('/api/audit/siem/') && i?.method === 'DELETE')
    ).toBe(false);
  });

  it('11. A search with no match offers Clear filters and restores the list', async () => {
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAudit();
    await waitFor(() => expect(screen.getByText('Device added')).toBeInTheDocument());

    await user.type(screen.getByLabelText(/Search audit log events/i), 'no-such-event');
    expect(await screen.findByText(/no results/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear filters/i }));
    expect(await screen.findByText('Device added')).toBeInTheDocument();
  });

  it('12. Says what happened and to whom, and keeps the English sentence of the server for the details', async () => {
    const entry = (id: string, event_type: string, message: string, target_name: string | null = null) => ({
      ...mockEvents[0]!,
      id,
      event_type,
      message,
      target_name
    });
    eventsState = [
      entry('in', 'AUTH_LOGIN', 'User admin logged in successfully', 'admin'),
      entry('ok', 'NODE_APPROVE', 'Node NAS (nod-1) approved', 'NAS'),
      entry('kind', 'NODE_SET_DAITA', 'DAITA turned on for nod-1', 'NAS'),
      entry('new', 'SOMETHING_NEW', 'Something this page has no words for')
    ];
    vi.stubGlobal('fetch', setupFetchMock());
    const user = userEvent.setup();
    renderAudit();
    const row = (await screen.findByText('Device approved')).closest('tr')!;
    expect(row).toHaveTextContent('NAS');
    expect(screen.getByText('Device changed')).toBeInTheDocument();
    expect(screen.getByText('Signed in').parentElement).not.toHaveTextContent('adminadmin');
    expect(screen.queryByText(/approved$/)).toHaveTextContent('Device approved');
    expect(screen.queryByText(/turned on|no words for/)).not.toBeInTheDocument();
    await user.click(within(row).getByRole('button'));
    expect(await screen.findByText('Node NAS (nod-1) approved')).toHaveAttribute('lang', 'en');
  });

  it('13. Begins with fifty entries, adds older ones, and can leave out who came and went', async () => {
    const all = Array.from({ length: 70 }, (_, index) => ({
      ...mockEvents[0]!,
      id: `n-${index}`,
      sequence_num: index
    }));
    const base = setupFetchMock();
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (!String(url).includes('/audit/events')) return base(url, init);
        asked.push(String(url).split('?')[1]!);
        const limit = Number(new URL(String(url), 'http://x').searchParams.get('limit'));
        return Promise.resolve(
          new Response(JSON.stringify({ audit_logs: all.slice(0, limit) }), {
            headers: { 'content-type': 'application/json' }
          })
        );
      })
    );
    const user = userEvent.setup();
    renderAudit();
    await waitFor(() => expect(screen.getAllByText('Device added')).toHaveLength(50));
    await user.click(screen.getByRole('button', { name: 'Older' }));
    await waitFor(() => expect(screen.getAllByText('Device added')).toHaveLength(70));
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
    await user.click(screen.getByText('Sign-ins and sign-outs'));
    await waitFor(() => expect(asked.at(-1)).toBe('limit=100&sign_ins=0'));
    // A search looks further back than what is shown.
    await user.type(screen.getByLabelText(/Search audit log events/i), 'x');
    await waitFor(() => expect(asked.at(-1)).toBe('limit=250&sign_ins=0'));
  });

  it('says why a check failed in words, and keeps the code under Details', async () => {
    verificationState = { valid: false, reason: 'UNKNOWN_KEY', broken_at_sequence: 2 };
    vi.stubGlobal('fetch', setupFetchMock());
    renderAudit();
    await userEvent.setup().click(await screen.findByTestId('verify-chain-button'));

    const card = await screen.findByTestId('verification-tamper-card');
    expect(card).toHaveTextContent("Reason: An entry is signed with a key this server doesn't have");
    expect(within(card).getByText('UNKNOWN_KEY').closest('details')).toHaveTextContent('Details');
  });

  it('Keeps its title while the server does not answer, and when it answers with an error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined))
    );
    const { unmount } = renderAudit();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Audit log');
    unmount();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ error: 'down' }, 500))
    );
    renderAudit();
    expect((await screen.findAllByRole('button', { name: 'Try again' })).length).toBe(1);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Audit log');
  });
});
