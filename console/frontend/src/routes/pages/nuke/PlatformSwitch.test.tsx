import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createQueryClient } from '../../../services/queries';
import { expectNoAxeViolations, renderUI } from '../../../test/harness';
import { PlatformSwitch } from './PlatformSwitch';

const ON = {
  configured: true,
  status: 'active',
  set_by: 'anna',
  set_at: '2026-12-01T10:00:00Z',
  next_deadline_at: '2027-01-01T10:00:00Z',
  heartbeat_interval_seconds: 30 * 86_400,
  reminder_heard: true
};

function show(status: Record<string, unknown>, answers: Record<string, [number, unknown]> = {}) {
  const sent: Record<string, unknown> = {};
  const now = { status };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url).split('/owner-dms/')[1] ?? '';
      if (init?.method !== 'POST') return new Response(JSON.stringify(now.status), { status: 200 });
      sent[path] = JSON.parse(String(init.body));
      const [code, body] = answers[path] ?? [200, { success: true }];
      return new Response(JSON.stringify(body), { status: code });
    })
  );
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <PlatformSwitch />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return { ...view, sent, now };
}

describe('the switch that erases the platform', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is off, and is turned on with a phrase typed twice and the own password', async () => {
    const user = userEvent.setup();
    const { sent, container } = show({ configured: false, status: 'inactive', reminder_heard: true });
    await user.click(await screen.findByRole('button', { name: 'Turn on' }));
    const dialog = await screen.findByRole('dialog');
    // What is lost is read without opening anything.
    expect(dialog).toHaveTextContent(
      /people, devices, rules and log of every organization are erased for good, also under a legal hold/
    );
    await expectNoAxeViolations(container);

    const save = within(dialog).getByRole('button', { name: 'Turn on' });
    await user.type(within(dialog).getByLabelText(/Phrase to confirm with/), 'a long phrase');
    await user.type(within(dialog).getByLabelText(/Repeat the phrase/), 'a long phrasf');
    expect(within(dialog).getByText('The two phrases are not the same.')).toBeInTheDocument();
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Repeat the phrase/), '{Backspace}e');
    await user.type(within(dialog).getByLabelText(/Your own password/, { selector: 'input' }), 'mine');
    await user.click(save);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.setup).toEqual({
      passphrase: 'a long phrase',
      heartbeat_interval_seconds: 30 * 86_400,
      password: 'mine'
    });
    expect(screen.getByText(/The first confirmation is due by/)).toBeInTheDocument();
  });

  it('says until when, and is turned off with the own password', async () => {
    const user = userEvent.setup();
    const { sent, now } = show(ON);
    expect(await screen.findByText(/everything is erased on .*\d{2}:\d{2}/)).toBeInTheDocument();
    expect(screen.queryByText(/No administrator gets alerts/)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Turn off' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Your own password/, { selector: 'input' }), 'mine');
    now.status = { configured: false, status: 'inactive' };
    await user.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByText('Off: nothing is erased by itself any more.')).toBeInTheDocument();
    expect(sent.off).toEqual({ password: 'mine' });
    expect(await screen.findByRole('button', { name: 'Turn on' })).toBeInTheDocument();
  });

  it('keeps the dialog open when the password is wrong', async () => {
    const user = userEvent.setup();
    show(ON, { off: [400, { error: 'no', code: 'own_password_wrong' }] });
    await user.click(await screen.findByRole('button', { name: 'Turn off' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Your own password/, { selector: 'input' }), 'wrong');
    await user.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/nothing is erased by itself any more/)).toBeNull();
  });

  it('says when nobody would be warned, and that an address does not stay', async () => {
    const user = userEvent.setup();
    show({ ...ON, reminder_heard: false, webhook_url_configured: true });
    expect(await screen.findByText(/nobody is warned before the deadline/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Turn on alerts' })).toHaveAttribute('href', '/settings#alerts');
    await user.click(screen.getByRole('button', { name: 'Change' }));
    expect(await screen.findByText('The address of before does not stay: write it again.')).toBeInTheDocument();
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Phrase to confirm with/), 'words');
    await user.type(within(dialog).getByLabelText(/Repeat the phrase/), 'words');
    expect(within(dialog).getByRole('button', { name: 'Turn on' })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /nobody is warned/ }));
    expect(within(dialog).getByRole('button', { name: 'Turn on' })).toBeEnabled();
  });

  it('offers nothing while it erases', async () => {
    show({ ...ON, status: 'triggered' });
    expect(await screen.findByText('Erasing everything')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Turn|Change|I am here/ })).toBeNull();
  });
});
