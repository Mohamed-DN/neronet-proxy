import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../i18n';
import { createQueryClient } from '../services/queries';
import { expectAccessibleInBothThemes, renderUI } from '../test/harness';
import AddDeviceDialog from './AddDeviceDialog';

const auth = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: auth.user, role: null, isAuthenticated: true })
}));

const t = (key: string) => i18n.t(`devices.${key}`, { ns: 'devices' });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function dialog(orgRole: string | null) {
  auth.user = { id: 'u1', username: 'someone', role: 'user', org_role: orgRole };
  return (
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <AddDeviceDialog open onOpenChange={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('AddDeviceDialog', () => {
  let fleet: unknown[] = [];
  let sent: unknown[] = [];

  beforeEach(() => {
    fleet = [{ id: 'old', name: 'Office PC', overlay_ipv4: '100.64.0.2' }];
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/nodes') return json({ nodes: fleet });
        if (url === '/api/preauth-keys') {
          sent.push(JSON.parse(String(init?.body)));
          return json({ id: 'k1', enrolment_string: 'abc-123', expires_at: '2026-11-11T00:00:00Z' });
        }
        return json({});
      }) as unknown as typeof fetch
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('offers both choices to a network administrator', () => {
    renderUI(dialog('network_admin'));

    expect(screen.getByRole('radiogroup')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: t('profile.title') })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: t('agent.title') })).toBeInTheDocument();
  });

  it('offers only the phone or computer choice to a member', () => {
    renderUI(dialog('member'));

    expect(screen.getByRole('radio', { name: t('profile.title') })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: t('agent.title') })).toBeNull();
  });

  it('asks for a name, gives the commands with the key in them, and says when the server is in', async () => {
    const user = userEvent.setup();
    renderUI(dialog('network_admin'));

    await user.click(screen.getByRole('radio', { name: t('agent.title') }));
    const create = screen.getByRole('button', { name: t('agent.create') });
    expect(create).toBeDisabled();
    await user.type(screen.getByLabelText(/Name of the server/, { selector: 'input, textarea, select' }), 'Office NAS');
    await user.click(create);

    const run = await screen.findByTestId('agent-run-command');
    expect(run).toHaveTextContent('SOVEREIGN_ENROLMENT_KEY=abc-123');
    expect(run).not.toHaveTextContent('SOVEREIGN_LAN');
    expect(run).toHaveTextContent(`SOVEREIGN_CONTROL_PLANE_URL=${window.location.origin}`);
    expect(sent).toEqual([expect.objectContaining({ device_name: 'Office NAS', is_reusable: false })]);
    expect(screen.getByRole('status')).toHaveTextContent('Waiting for Office NAS');

    // A device that was already there under another name is not the one that is awaited.
    fleet = [
      { id: 'old', name: 'Office PC', overlay_ipv4: '100.64.0.2' },
      { id: 'new', name: 'Office NAS', overlay_ipv4: '100.64.0.9' }
    ];
    await waitFor(() => expect(screen.getByText(/Office NAS is on the network/)).toBeInTheDocument(), {
      timeout: 5000
    });
    expect(screen.getByRole('link', { name: 'Open its page' })).toHaveAttribute('href', '/nodes/new');
  });

  it('lets the server open its whole network only when that was chosen', async () => {
    const user = userEvent.setup();
    renderUI(dialog('network_admin'));
    await user.click(screen.getByRole('radio', { name: t('agent.title') }));
    await user.type(screen.getByLabelText(/Name of the server/, { selector: 'input, textarea, select' }), 'Office NAS');
    await user.click(screen.getByRole('checkbox', { name: t('agent.wholeNetwork') }));
    await user.click(screen.getByRole('button', { name: t('agent.create') }));
    expect(await screen.findByTestId('agent-run-command')).toHaveTextContent(
      '-e SOVEREIGN_LAN_NETWORKS=auto -e SOVEREIGN_LAN_WHOLE=true'
    );
  });

  it('recognises a server whose taken name ended in a number, and not its neighbour', async () => {
    const user = userEvent.setup();
    renderUI(dialog('network_admin'));
    await user.click(screen.getByRole('radio', { name: t('agent.title') }));
    await user.type(screen.getByLabelText(/Name of the server/, { selector: 'input, textarea, select' }), 'Server 2');
    await user.click(screen.getByRole('button', { name: t('agent.create') }));
    await screen.findByTestId('agent-run-command');

    fleet = [
      { id: 'other', name: 'Server 1', overlay_ipv4: '100.64.0.8' },
      { id: 'new', name: 'Server 2 2', overlay_ipv4: '100.64.0.9' }
    ];
    await waitFor(() => expect(screen.getByText(/Server 2 2 is on the network/)).toBeInTheDocument(), {
      timeout: 5000
    });
    expect(screen.getByRole('link', { name: 'Open its page' })).toHaveAttribute('href', '/nodes/new');
  });

  it('has no accessibility violations in light or dark', async () => {
    await expectAccessibleInBothThemes(dialog('network_admin'));
  });
});
