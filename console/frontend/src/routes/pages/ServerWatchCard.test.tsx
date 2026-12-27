import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { ServerWatchCard } from './ServerWatchCard';

const oracle = { id: 'n1', name: 'Oracle', beside: [] as string[] };
const nas = { id: 'n2', name: 'NAS', beside: ['Phone', 'Printer'] };
const watching = (more = {}) => ({ name: 'Oracle', state: 'ready', trial: null, ...more });

/** The control plane, which answers with `first`, and each change in turn with the next of `answers`. */
function show(first: unknown, ...answers: unknown[]) {
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const changes = init?.method && init.method !== 'GET';
      if (changes) sent.push(`${init.method} ${url} ${init.body ?? ''}`.trim());
      const body = (changes ? answers.shift() : first) as { status?: number };
      if (!body.status) first = body;
      return new Response(JSON.stringify(body), { status: body.status ?? 200 });
    })
  );
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <ServerWatchCard codes />
    </QueryClientProvider>
  );
  return { ...view, sent };
}

describe("the device that tells when the server isn't responding", () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is chosen with the own password and a code, and warns of one in the same house', async () => {
    const { sent, container } = show(
      { watch: null, devices: [nas, oracle], anybody_hears: true },
      { status: 400, error: 'wrong', code: 'second_factor_invalid' },
      { watch: watching({ state: 'preparing' }), devices: [nas, oracle], anybody_hears: true }
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Select device' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Turn on' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'NAS' }));
    expect(within(dialog).getByRole('status')).toHaveTextContent(/same internet connection as: Phone, Printer/);
    await userEvent.click(within(dialog).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'Oracle' }));
    expect(within(dialog).queryByRole('status')).toBeNull();
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.type(within(dialog).getByRole('textbox'), '123 456');
    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect(await within(dialog).findByText(/^That code isn't right/)).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('Setting up')).toBeInTheDocument();
    expect(sent[1]).toMatch(/server-watch .*"node_id":"n1","current_password":"secret","totp_code":"123456"/);
    await expectNoAxeViolations(container);
  });

  it('gets a bot of its own when somebody wants that, and says what to do when it is no longer the watch', async () => {
    const at = (telegram: unknown, more = {}) => ({
      watch: watching({ can_write: true, ...more }),
      devices: [oracle],
      telegram,
      anybody_hears: true
    });
    const bot = { username: 'far_bot', refused: false, in_use: true, linked: false };
    const { sent, container } = show(at(null), { status: 409, error: 'x', code: 'telegram_same_bot' }, at(bot));
    await userEvent.click(await screen.findByRole('button', { name: 'Set up Oracle bot' }));
    let dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Oracle receives this bot's token/);
    await userEvent.type(within(dialog).getByLabelText(/^Token/, { selector: 'input' }), '123456789:abc');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.type(within(dialog).getByRole('textbox'), '123456');
    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await within(dialog).findByText(/The server already uses this bot/)).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('@far_bot')).toBeVisible();
    expect(sent[1]).toMatch(/^PUT .*\/server-watch\/telegram .*"token":"123456789:abc","current_password":"secret"/);
    await expectNoAxeViolations(container);

    await userEvent.click(screen.getByRole('button', { name: 'Connect Telegram account' }));
    dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(sent[2]).toMatch(/^POST .*\/server-watch\/telegram\/link /));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(sent.at(-1)).toMatch(/^(POST|DELETE) .*\/server-watch\/telegram\/link/));
  });

  it('says that a device which watches no more still has the token', async () => {
    show({
      watch: watching({ state: 'ended', can_write: false }),
      devices: [oracle],
      telegram: { username: 'far_bot', refused: false, in_use: false, linked: true },
      anybody_hears: true
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/still has the token of @far_bot.*\/revoke/);
    expect(screen.queryByRole('button', { name: 'Remove bot' })).toBeNull();
  });

  it('says to look at Telegram after a trial when a chat is linked', async () => {
    show({
      watch: watching({ can_write: true, trial: { sent: 1, of: 1, waiting: false } }),
      devices: [oracle],
      telegram: { username: 'far_bot', refused: false, in_use: true, linked: true },
      anybody_hears: true
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/^Test message sent/);
  });

  it('offers no bot for a device that cannot write to Telegram', async () => {
    show({ watch: watching({ can_write: false }), devices: [oracle], telegram: null, anybody_hears: true });
    await screen.findByText('On');
    expect(screen.queryByRole('button', { name: 'Set up Oracle bot' })).toBeNull();
  });

  it('is tried, and says whether that arrived', async () => {
    const at = (trial: unknown) => ({ watch: watching({ trial }), devices: [oracle], anybody_hears: true });
    const { sent } = show(
      at(null),
      at({ sent: 1, of: 1, waiting: false }),
      { status: 409, error: 'x', code: 'nobody_to_tell' },
      { status: 400, error: 'x', code: 'own_password_wrong' },
      { watch: null, devices: [oracle], anybody_hears: true }
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Send test notification' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/^Notification sent/);
    await userEvent.click(screen.getByRole('button', { name: 'Send test notification' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/on notifications on one of your phones or/);
    await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(await within(dialog).findAllByRole('alert')).toHaveLength(1);
    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByRole('button', { name: 'Select device' })).toBeInTheDocument();
    expect(sent.map((s) => s.split(' ')[0])).toEqual(['POST', 'POST', 'DELETE', 'DELETE']);
    expect(sent.at(-1)).toContain('{"current_password":"secret"}');
  });

  it('says when nothing would arrive', async () => {
    const { unmount } = show({ watch: watching(), devices: [], anybody_hears: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Turn one on above/);
    unmount();
    const { unmount: next } = show({
      watch: watching({ trial: { sent: 0, of: 1, waiting: false } }),
      devices: [],
      anybody_hears: true
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Test notification not delivered/);
    next();
    const { unmount: last } = show({ watch: watching({ state: 'ended' }), devices: [], anybody_hears: true });
    expect(await screen.findByText(/was blocked, removed or assigned to another user/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send test notification' })).toBeNull();
    last();
    show({ watch: null, devices: [], anybody_hears: true });
    expect(await screen.findByText(/No external device/)).toBeInTheDocument();
  });
});
