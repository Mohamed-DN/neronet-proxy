import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import type { ConsoleUser } from '../../services/session';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { ProgramsCard } from './ProgramsCard';

const show = (user: Partial<ConsoleUser> = {}) =>
  renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter>
        <ProgramsCard user={{ id: 'u', username: 'anna', role: 'admin', ...user } as ConsoleUser} />
      </MemoryRouter>
    </QueryClientProvider>
  );

const key = (fields: object) => ({
  id: 'cnk-1',
  name: 'Home automation',
  can: ['devices', 'wake'],
  created_at: '2026-12-26T10:00:00Z',
  expires_at: '2027-03-26T10:00:00Z',
  last_used_on: '2026-12-25',
  made_by: 'anna',
  wakes: 'NAS',
  ended_at: null,
  ended_why: null,
  ...fields
});
const SECRET = `nnk_${'a1B-'.repeat(10)}xyz`;

type Answer = { status: number; body: unknown };
const answer = ({
  keys = [key({})] as unknown[],
  services = [] as unknown[],
  post = { status: 201, body: { key: { name: 'Dashboard', key: SECRET } } } as Answer,
  /** Undefined is an older server, which has no such route. */
  bots = undefined as unknown[] | undefined
} = {}) => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(JSON.stringify(post.body), { status: post.status });
    if (init?.method === 'DELETE') return new Response('{}', { status: 200 });
    if (url.endsWith('/bots')) return new Response(JSON.stringify({ bots }), { status: bots ? 200 : 404 });
    return new Response(JSON.stringify(url.includes('/services') ? { services } : { keys }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
const sent = (fetch: ReturnType<typeof answer>, method: string) =>
  fetch.mock.calls.filter(([, init]) => init?.method === method);

describe('ProgramsCard', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows what each key may do and until when, and why one stopped', async () => {
    answer({
      keys: [
        key({}),
        key({ id: 'cnk-2', name: 'Old panel', ended_at: '2026-12-20T10:00:00Z', ended_why: 'maker' }),
        key({ id: 'cnk-3', name: 'Copy', ended_at: '2026-12-21T10:00:00Z', ended_why: 'restore' })
      ]
    });
    const { container } = show();
    expect(
      await screen.findByText(/devices, turns on NAS · expires on .*\d{1,2}.* · last used on/)
    ).toBeInTheDocument();
    expect(screen.getByText(/its creator is no longer an administrator/)).toBeInTheDocument();
    expect(screen.getByText(/because a backup was restored/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Revoke the API key/ })).toHaveLength(1);
    await expectNoAxeViolations(container);
  });

  it('is only for who runs the network', () => {
    const fetch = answer();
    show({ role: 'user', org_role: 'member' } as Partial<ConsoleUser>);
    expect(screen.queryByText('API keys')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('makes a key with nothing ticked beforehand, and shows it once', async () => {
    const user = userEvent.setup();
    const fetch = answer({ keys: [], services: [{ id: 's1', name: 'NAS', wake: 'off' }] });
    show();
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    const make = within(dialog).getByRole('button', { name: 'Create API key' });
    for (const box of within(dialog).getAllByRole('checkbox')) expect(box).not.toBeChecked();
    expect(within(dialog).queryByRole('checkbox', { name: 'Turn on a computer' })).toBeNull();
    await user.type(within(dialog).getByLabelText(/^Program name/), 'Dashboard');
    expect(make).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: /Read devices/ }));
    await user.type(within(dialog).getByLabelText(/your own password/i, { selector: 'input' }), 'secret');
    await user.click(make);

    expect(await screen.findByText(SECRET)).toBeInTheDocument();
    expect(JSON.parse(String(sent(fetch, 'POST')[0]?.[1]?.body))).toEqual({
      name: 'Dashboard',
      can: ['devices'],
      days: 90,
      current_password: 'secret'
    });
    // Escape would lose what cannot be shown again.
    await user.keyboard('{Escape}');
    expect(screen.getByText(SECRET)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByText(SECRET)).toBeNull());
  });

  it('asks which computer it may wake, and for the code of who has one', async () => {
    const user = userEvent.setup();
    const fetch = answer({
      services: [{ id: 's1', name: 'NAS', wake: 'ready' }],
      post: { status: 400, body: { error: 'no', code: 'second_factor_invalid' } }
    });
    show({ totp_enabled: true });
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    const make = within(dialog).getByRole('button', { name: 'Create API key' });
    await user.type(within(dialog).getByLabelText(/^Program name/), 'Panel');
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Turn on a computer' }));
    expect(make).toBeDisabled();
    await user.click(within(dialog).getByRole('combobox', { name: /Computer/ }));
    await user.click(await screen.findByRole('option', { name: 'NAS' }));
    await user.type(within(dialog).getByLabelText(/verification code/i), '123 456');
    await user.click(make);
    expect(await within(dialog).findByText(/That code|code is not right|code does not/i)).toBeInTheDocument();
    expect(JSON.parse(String(sent(fetch, 'POST')[0]?.[1]?.body))).toMatchObject({
      can: ['wake'],
      wake_service_id: 's1',
      totp_code: '123456'
    });
  });

  it('asks before it ends one', async () => {
    const user = userEvent.setup();
    const fetch = answer();
    show();
    await user.click(await screen.findByRole('button', { name: 'Revoke the API key Home automation' }));
    expect(await screen.findByText(/The program loses access at once/)).toBeInTheDocument();
    expect(sent(fetch, 'DELETE')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(sent(fetch, 'DELETE')[0]?.[0]).toMatch(/\/connect-keys\/cnk-1$/));
  });

  const opened = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: 'Create API key' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(/Program name/), 'Kuma');
    return dialog;
  };

  it('makes a key that only sends, through the chosen bot, and shows how to use it', async () => {
    const user = userEvent.setup();
    const fetch = answer({
      keys: [],
      bots: [
        { id: 'bot-1', name: 'Kuma bot' },
        { id: 'bot-2', name: 'Panel bot' }
      ]
    });
    show();
    const dialog = await opened(user);
    const make = within(dialog).getByRole('button', { name: 'Create API key' });
    const devices = within(dialog).getByRole('checkbox', { name: /^Read devices/ });
    await user.click(devices);
    const tell = await within(dialog).findByRole('checkbox', { name: 'Send notifications' });
    await user.click(tell);
    expect(devices).not.toBeChecked();
    await user.click(devices);
    expect(tell).not.toBeChecked();
    await user.click(tell);
    expect(make).toBeDisabled();
    await user.click(within(dialog).getByRole('combobox', { name: /^Bot/ }));
    await user.click(await screen.findByRole('option', { name: 'Panel bot' }));
    await expectNoAxeViolations(dialog);
    await user.click(make);
    const address = `${window.location.origin}/api/connect/v1/tell`;
    expect(await screen.findByText(address)).toBeInTheDocument();
    expect(screen.getByText(/^curl /)).toHaveTextContent(`Bearer ${SECRET}`);
    expect(screen.getByText(/^curl /)).toHaveTextContent(`-d '{"text":"Test"}' ${address}`);
    expect(screen.getByText(/^Uptime Kuma and Apprise/)).toBeInTheDocument();
    expect(JSON.parse(String(sent(fetch, 'POST')[0]?.[1]?.body))).toMatchObject({ can: ['tell'], bot_id: 'bot-2' });
  });

  it('takes the only bot without asking, and says which names a sending key may not have', async () => {
    const user = userEvent.setup();
    const fetch = answer({
      keys: [],
      bots: [{ id: 'bot-1', name: 'Kuma bot' }],
      post: { status: 400, body: { error: 'no', code: 'invalid_name' } }
    });
    show();
    const dialog = await opened(user);
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Send notifications' }));
    expect(within(dialog).queryByRole('combobox', { name: /^Bot/ })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'Create API key' }));
    expect(await within(dialog).findByText(/^Choose a name without NeroNet/)).toBeVisible();
    expect(JSON.parse(String(sent(fetch, 'POST')[0]?.[1]?.body))).toMatchObject({ bot_id: 'bot-1' });
  });

  it('says where to add a bot when there is none', async () => {
    const user = userEvent.setup();
    answer({ keys: [], bots: [] });
    show();
    const dialog = await opened(user);
    await user.click(await within(dialog).findByRole('checkbox', { name: 'Send notifications' }));
    expect(within(dialog).getByRole('link', { name: 'Notification channels' })).toHaveAttribute(
      'href',
      '/alerts/where'
    );
    expect(within(dialog).getByRole('button', { name: 'Create API key' })).toBeDisabled();
  });

  it('offers no sending key with an older server, and names the bot of one in the list', async () => {
    const user = userEvent.setup();
    const fetch = answer({ keys: [key({ can: ['tell'], wakes: null, bot: 'Kuma bot' })] });
    show();
    expect(await screen.findByText(/notifications through Kuma bot · expires on/)).toBeInTheDocument();
    const dialog = await opened(user);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.endsWith('/bots'))).toBe(true));
    expect(within(dialog).queryByRole('checkbox', { name: 'Send notifications' })).toBeNull();
  });
});
