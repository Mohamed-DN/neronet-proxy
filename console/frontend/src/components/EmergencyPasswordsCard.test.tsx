import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../test/harness';
import { modules, stubServer } from '../test/sessionStub';
import EmergencyPasswordsCard from './EmergencyPasswordsCard';

const auth = vi.hoisted(() => ({ user: {} as Record<string, unknown>, noteAccess: vi.fn() }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => auth }));

const person = (org_role: string) => ({ id: 'usr-1', username: 'anna', organization_id: 'org-1', org_role });
let server: ReturnType<typeof stubServer>;

beforeEach(() => {
  auth.user = person('owner');
  auth.noteAccess.mockClear();
  server = stubServer({ '/organizations/org-1/modules': modules(true) });
});
afterEach(() => vi.unstubAllGlobals());

const show = () =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <EmergencyPasswordsCard />
    </QueryClientProvider>
  );

const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const field = (label: RegExp) => screen.getByLabelText(label, { selector: 'input' });
const rows = () => screen.queryAllByRole('heading', { level: 3 }).map((h) => h.textContent);
/** The card without the ids React makes up, which count the renders of the whole test run. */
const drawing = (container: HTMLElement) => container.firstElementChild!.outerHTML.replace(/:r[0-9a-z]+:/g, '');

async function type(chosen: string, own = 'my own password') {
  await userEvent.type(field(/^New password/), chosen);
  await userEvent.type(field(/^Repeat the password/), chosen);
  await userEvent.type(field(/^Your current password/), own);
}

describe('emergency passwords', () => {
  it('offers Set and Remove for each to owners and administrators, and no duress one to the others', async () => {
    const { container, unmount } = show();
    await screen.findByRole('heading', { name: 'Additional passwords' });
    expect(rows()).toEqual(['Unlock password', 'Duress password', 'Nuke password']);
    for (const name of rows()) {
      expect(screen.getByRole('button', { name: `Set: ${name}` })).toBeEnabled();
      expect(screen.getByRole('button', { name: `Remove: ${name}` })).toBeEnabled();
    }
    await expectNoAxeViolations(container);
    unmount();

    for (const role of ['member', 'network_admin', 'auditor']) {
      auth.user = person(role);
      const other = show();
      await screen.findByRole('heading', { name: 'Additional passwords' });
      expect(rows()).toEqual(['Unlock password', 'Nuke password']);
      other.unmount();
    }
  });

  it('is not there where the organisation has these passwords off', async () => {
    server = stubServer({ '/organizations/org-1/modules': modules(false) });
    const { container } = show();
    await waitFor(() => expect(server.asked).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('h2')).toBeNull();
    expect(server.sent).toEqual([]);
  });

  it('looks the same before and after a password is set or removed, and asks the server for none of it', async () => {
    const { container } = show();
    await screen.findByRole('heading', { name: 'Additional passwords' });
    const before = drawing(container);

    await press('Set: Unlock password');
    await type('open sesame now');
    await press('Set');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(drawing(container)).toBe(before);

    await press('Remove: Nuke password');
    await press('Remove');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(drawing(container)).toBe(before);
    expect(server.asked).toEqual(['/organizations/org-1/modules']);
  });

  it('sets the unlock password, says Saved and takes the session as an ordinary one again', async () => {
    show();
    await press('Set: Unlock password');
    expect(screen.queryByLabelText('Confirmation phrase')).toBeNull();
    await type('open sesame now');
    await press('Set');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(server.sent).toEqual([
      {
        method: 'POST',
        url: '/auth/setup-passwords',
        body: { current_password: 'my own password', pwd_root: 'open sesame now' }
      }
    ]);
    expect(auth.noteAccess).toHaveBeenCalledWith('standard');
  });

  it('asks for the phrase before a password that destroys, and says what it destroys', async () => {
    show();
    await press('Set: Duress password');
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('deletes every hidden segment with its devices');
    expect(dialog).toHaveTextContent('Backups and copies on other computers are not deleted.');
    expect(dialog).toHaveTextContent('every use really deletes the data.');
    await expectNoAxeViolations(dialog);

    await type('under duress 99');
    expect(within(dialog).getByRole('button', { name: 'Set' })).toBeDisabled();
    await userEvent.type(field(/^Confirmation phrase/), 'CONFIRM DESTRUCTION');
    await press('Set');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(server.sent[0]!.body).toEqual({ current_password: 'my own password', pwd_stealth: 'under duress 99' });
    expect(auth.noteAccess).not.toHaveBeenCalled();
  });

  it('keeps the button off until the password is long enough and typed twice alike', async () => {
    show();
    await press('Set: Unlock password');
    await userEvent.type(field(/^New password/), 'short');
    await userEvent.type(field(/^Repeat the password/), 'short');
    await userEvent.type(field(/^Your current password/), 'mine');
    const button = screen.getByRole('button', { name: 'Set' });
    expect(button).toBeDisabled();
    await userEvent.type(field(/^New password/), ' but longer');
    expect(screen.getByText('The two passwords are not the same.')).toBeInTheDocument();
    expect(button).toBeDisabled();
  });

  it('removes with the own password and answers alike for every one', async () => {
    show();
    await press('Remove: Duress password');
    await userEvent.type(field(/^Your own password/), 'my own password');
    await press('Remove');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(server.sent[0]!.body).toEqual({ current_password: 'my own password', remove: ['pwd_stealth'] });
    expect(auth.noteAccess).not.toHaveBeenCalled();

    await press('Remove: Unlock password');
    expect(screen.getByRole('dialog')).toHaveTextContent('even with a new password');
    await press('Remove');
    await waitFor(() => expect(auth.noteAccess).toHaveBeenCalledWith('standard'));
  });

  it('says in its own words that the password is the current one, and shows a wrong own password at its field', async () => {
    show();
    await press('Set: Unlock password');
    await type('open sesame now');
    server.next.push({ status: 400, body: { error: 'Each password must be different' } });
    await press('Set');
    expect(await screen.findByText('Choose one that differs from your current password.')).toBeInTheDocument();
    expect(screen.queryByText('Each password must be different')).toBeNull();

    server.next.push({ status: 400, body: { error: 'Incorrect current password', code: 'own_password_wrong' } });
    await press('Set');
    expect(await screen.findByText('Your own password is not right.')).toBeInTheDocument();
    expect(screen.queryByText(/No changes were made/)).toBeNull();
    expect(screen.queryByText('Saved.')).toBeNull();
  });
});
