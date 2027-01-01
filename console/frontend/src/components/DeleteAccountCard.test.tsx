import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries/client';
import { readArrival, setArrival } from '../services/sharedSignIn';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { modules, stubServer } from '../test/sessionStub';
import DeleteAccountCard from './DeleteAccountCard';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown>, logout: vi.fn(async () => {}) }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));

let server: ReturnType<typeof stubServer>;
const serve = (status: unknown, enabled = true) =>
  (server = stubServer({ '/organizations/org-1/modules': modules(enabled), '/nuke/user/status': status }));

beforeEach(() => {
  auth.user = { id: 'usr-1', username: 'anna', organization_id: 'org-1', org_role: 'member' };
  auth.logout.mockClear();
});
afterEach(() => {
  setArrival();
  vi.unstubAllGlobals();
});

const show = () =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <DeleteAccountCard />
      </MemoryRouter>
    </QueryClientProvider>
  );
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const own = () => screen.getByLabelText(/^Your password/, { selector: 'input' });
const pad = (part: number) => String(part).padStart(2, '0');

describe('deleting one’s own account', () => {
  it('says what goes and what stays, and schedules the start of the chosen day here', async () => {
    serve({ active: false, scheduled_deletion_at: null });
    const { container } = show();
    await press('Delete account');
    await expectNoAxeViolations(container);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/The devices lose access to the network.*Your name stays in the audit log/);
    await expectNoAxeViolations(dialog);

    const date = screen.getByLabelText(/^Date/, { selector: 'input' });
    const today = new Date();
    fireEvent.change(date, {
      target: { value: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}` }
    });
    expect(screen.getByRole('button', { name: 'Schedule deletion' })).toBeDisabled();
    fireEvent.change(date, { target: { value: '2099-03-05' } });
    await userEvent.type(own(), 'mine');
    await press('Schedule deletion');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.sent).toEqual([
      {
        method: 'POST',
        url: '/nuke/user/schedule',
        body: { current_password: 'mine', scheduled_deletion_at: new Date(2099, 2, 5).toISOString() }
      }
    ]);
    expect(screen.getByRole('status')).toHaveTextContent('Deletion scheduled.');
  });

  it('shows the date and why it would be refused, and calls it off with the own password', async () => {
    serve({ active: true, scheduled_deletion_at: '2099-03-05T10:00:00.000Z', warning: { code: 'last_owner' } });
    show();
    expect(await screen.findByText(/^Deletion date:/)).toHaveTextContent('2099');
    expect(screen.getByText('Scheduled')).toBeInTheDocument();
    expect(screen.getByText(/only owner of an organization/)).toBeInTheDocument();
    await press('Cancel deletion');
    expect(screen.getByRole('dialog')).toHaveTextContent(/only appears canceled or postponed/);
    await userEvent.type(own(), 'mine');
    await press('Cancel deletion');
    await waitFor(() => expect(server.sent).toHaveLength(1));
    expect(server.sent[0]).toEqual({
      method: 'POST',
      url: '/nuke/user/cancel-scheduled',
      body: { current_password: 'mine' }
    });
    expect(await screen.findByText('Deletion canceled.')).toBeInTheDocument();
  });

  it('deletes at once after the name and the password, says a refusal, and then signs out', async () => {
    serve({ active: false, scheduled_deletion_at: null });
    show();
    await press('Delete account');
    await userEvent.click(screen.getByRole('combobox', { name: /When/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Now' }));
    const go = () => screen.getAllByRole('button', { name: 'Delete account' }).at(-1)!;
    expect(go()).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/^Type anna to confirm/, { selector: 'input' }), 'anna');
    await userEvent.type(own(), 'mine');
    server.next.push({ status: 409, body: { error: 'no', code: 'last_administrator' } });
    await userEvent.click(go());
    expect(await screen.findByText(/Appoint another platform administrator first/)).toBeInTheDocument();
    expect(auth.logout).not.toHaveBeenCalled();
    await userEvent.click(go());
    await waitFor(() => expect(auth.logout).toHaveBeenCalledTimes(1));
    expect(readArrival().problem).toBe('account_deleted');
    expect(server.sent[1]!.body).toEqual({
      current_password: 'mine',
      confirmation_text: 'DELETE MY ACCOUNT',
      disclaimer_accepted: true
    });
  });

  it('is not there without the module', async () => {
    serve({ active: false }, false);
    const { container } = show();
    await new Promise((done) => setTimeout(done, 50));
    expect(container).toHaveTextContent('');
  });
});
