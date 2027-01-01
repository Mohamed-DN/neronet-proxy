import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { modules, stubServer } from '../test/sessionStub';
import DeadManCard from './DeadManCard';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));

const OFF = { configured: false, status: 'inactive' };
const ON = {
  configured: true,
  status: 'active',
  heartbeat_interval_seconds: 14 * 86_400,
  next_deadline_at: '2027-01-05T10:00:00.000Z',
  reminder_heard: true
};
let server: ReturnType<typeof stubServer>;
const serve = (status: unknown, enabled = true) =>
  (server = stubServer({ '/organizations/org-1/modules': modules(enabled), '/nuke/personal-dms/status': status }));

beforeEach(() => {
  auth.user = { id: 'usr-1', username: 'anna', organization_id: 'org-1', org_role: 'member' };
});
afterEach(() => vi.unstubAllGlobals());

const show = () =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <DeadManCard />
      </MemoryRouter>
    </QueryClientProvider>
  );
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const own = () => screen.getByLabelText(/^Your password/, { selector: 'input' });

describe('one’s own dead man’s switch', () => {
  it('says what turning it on does, sends the interval, and why nothing would be deleted today', async () => {
    serve(OFF);
    const { container } = show();
    await screen.findByText('Off');
    expect(screen.queryByRole('button', { name: 'Check in' })).toBeNull();
    await expectNoAxeViolations(container);

    await press('Turn on');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent("If you don't sign in before the deadline, your account and devices are deleted.");
    expect(dialog).toHaveTextContent("Anyone with your console open can see it's on and postpone it.");
    expect(dialog).toHaveTextContent("The duress password turns it off but doesn't postpone it");
    await expectNoAxeViolations(dialog);
    await userEvent.type(own(), 'mine');
    server.next.push({ status: 200, body: { success: true, warning: { code: 'last_owner' } } });
    // The server now says it is on.
    const after = server;
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(after.sent).toEqual([
      {
        method: 'POST',
        url: '/nuke/personal-dms/setup',
        body: { current_password: 'mine', heartbeat_interval_seconds: 30 * 86_400 }
      }
    ]);
    expect(screen.getByRole('status')).toHaveTextContent('Saved.');
  });

  it('keeps saying why the account would stay while the switch is on', async () => {
    serve(ON);
    show();
    await press('Change');
    server.next.push({ status: 200, body: { warning: { code: 'last_administrator' } } });
    await userEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect(
      await screen.findByText('While you are the only platform administrator, your account is not deleted.')
    ).toBeInTheDocument();
    // The interval it has stays chosen.
    expect(server.sent[0]!.body).toMatchObject({ heartbeat_interval_seconds: 14 * 86_400 });
  });

  it('shows the deadline, checks in, and turns off with the own password', async () => {
    serve(ON);
    show();
    expect(await screen.findByText(/^Next deadline:/)).toHaveTextContent(/Jan.* 5|5 Jan/);
    expect(screen.getByText('On')).toBeInTheDocument();
    expect(screen.queryByText(/You get no alerts/)).toBeNull();

    await press('Check in');
    expect(await screen.findByText('Checked in. The countdown has restarted.')).toBeInTheDocument();
    await press('Turn off');
    await userEvent.type(own(), 'mine');
    await userEvent.click(screen.getAllByRole('button', { name: 'Turn off' }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(server.sent.map((call) => [call.url, call.body])).toEqual([
      ['/nuke/personal-dms/heartbeat', undefined],
      ['/nuke/personal-dms/off', { current_password: 'mine' }]
    ]);
  });

  it('warns that no reminder arrives, with the way to the channels for those who have that page', async () => {
    serve({ ...ON, reminder_heard: false });
    const member = show();
    expect(await screen.findByText(/You get no alerts/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Turn on alerts' })).toBeNull();
    member.unmount();

    auth.user = { ...auth.user, org_role: 'owner' };
    show();
    expect(await screen.findByRole('link', { name: 'Turn on alerts' })).toHaveAttribute('href', '/alerts/where');
  });

  it('is not there, and asks for nothing, where the organisation has it off', async () => {
    serve(ON, false);
    const { container } = show();
    await waitFor(() => expect(server.asked).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('h2')).toBeNull();
    expect(server.asked).toEqual(['/organizations/org-1/modules']);
  });
});
