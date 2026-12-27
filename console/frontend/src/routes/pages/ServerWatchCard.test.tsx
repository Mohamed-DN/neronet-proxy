import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { ShellProvider, useShell } from '../shell';
import { ServerWatchCard } from './ServerWatchCard';

const Adding = () => (useShell().enrollOpen ? <p>{'adding'}</p> : null);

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
      <ShellProvider>
        <ServerWatchCard codes />
        <Adding />
      </ShellProvider>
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
    await userEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: 'Turn on' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'NAS' }));
    expect(within(dialog).getByRole('status')).toHaveTextContent(/same internet connection as: Phone, Printer/);
    await userEvent.click(within(dialog).getByRole('combobox'));
    await userEvent.click(await screen.findByRole('option', { name: 'Oracle' }));
    expect(within(dialog).queryByRole('status')).toBeNull();
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.type(within(dialog).getByRole('textbox', { name: /code/i }), '123 456');
    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    expect(await within(dialog).findByText(/^That code isn't right/)).toBeVisible();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(/^Waiting for the device/)).toBeInTheDocument();
    expect(sent[1]).toMatch(/server-watch .*"node_id":"n1","current_password":"secret","totp_code":"123456"/);
    await expectNoAxeViolations(container);
  });

  it('lets a device be called what the person calls it, and chooses it only when it took the name', async () => {
    const node = { id: 'n1', name: 'Go-Node-67be043e', beside: [] };
    const { sent } = show(
      { watch: null, devices: [node], anybody_hears: true },
      { status: 409, error: 'x', code: 'name_in_use' },
      { node: {} },
      { watch: watching(), devices: [node], anybody_hears: true }
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getByRole('textbox', { name: /Name of the device/ });
    expect(name).toHaveValue('Go-Node-67be043e');
    await userEvent.clear(name);
    await userEvent.type(name, 'Oracle');
    await userEvent.type(within(dialog).getByRole('textbox', { name: /code/i }), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(name).toBeInvalid());
    expect(sent).toHaveLength(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[1]).toMatch(/^PUT .*\/nodes\/n1 \{"name":"Oracle"\}$/);
    expect(sent[2]).toMatch(/^PUT .*\/server-watch .*"node_id":"n1"/);
  });

  it('asks before a device that seems to be beside the server is chosen', async () => {
    const { sent } = show(
      { watch: null, devices: [{ ...oracle, beside_server: true }], anybody_hears: true },
      { watch: watching(), devices: [oracle], anybody_hears: true }
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('status')).toHaveTextContent(/seems to be on the server's network/);
    await userEvent.type(within(dialog).getByRole('textbox', { name: /code/i }), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Turn on anyway' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatch(/"node_id":"n1".*"anyway":true/);
  });

  it('says that a device beside the server cannot tell', async () => {
    show({ watch: watching({ beside_server: true }), devices: [oracle], anybody_hears: true });
    expect(await screen.findByRole('alert')).toHaveTextContent(/goes off with the server/);
    expect(screen.getByRole('button', { name: 'Set up' })).toBeInTheDocument();
  });

  it('says that a device which watches no more still has the token', async () => {
    show({
      watch: watching({ state: 'ended', can_write: false }),
      devices: [oracle],
      telegram: { username: 'far_bot', refused: false, in_use: false, linked: true },
      anybody_hears: true
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/keeps the token of @far_bot.*\/revoke/);
  });

  it('says to look at Telegram after a trial when a chat is linked', async () => {
    show({
      watch: watching({ can_write: true, trial: { sent: 1, of: 1, waiting: false } }),
      devices: [oracle],
      telegram: { username: 'far_bot', refused: false, in_use: true, linked: true },
      anybody_hears: true
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/^Notification sent\. Check Telegram/);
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
    expect(await screen.findByRole('alert')).toHaveTextContent(/of your browsers first/);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Oracle' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findAllByRole('alert')).toHaveLength(1);
    await expectNoAxeViolations(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(sent.map((s) => s.split(' ')[0])).toEqual(['POST', 'POST', 'DELETE', 'DELETE']);
    expect(sent.at(-1)).toContain('{"current_password":"secret"}');
  });

  it('says when nothing would arrive', async () => {
    const { unmount } = show({ watch: watching(), devices: [], anybody_hears: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(/No channel receives/);
    unmount();
    const { unmount: next } = show({
      watch: watching({ trial: { sent: 0, of: 1, waiting: false } }),
      devices: [],
      anybody_hears: true
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/not delivered/);
    next();
    const { unmount: last } = show({ watch: watching({ state: 'ended' }), devices: [], anybody_hears: true });
    expect(await screen.findByText(/^Off: device blocked/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send test notification' })).toBeNull();
    last();
    show({ watch: null, devices: [], anybody_hears: true });
    expect(await screen.findByText('No external device')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add device' }));
    expect(screen.getByText('adding')).toBeInTheDocument();
  });
});
