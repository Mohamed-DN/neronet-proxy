import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { TelegramCard } from './TelegramCard';

const bot = { username: 'home_alerts_bot', refused: false };
const chat = {
  id: 'alr-1',
  way: 'telegram',
  label: 'Telegram',
  endpoint_hash: 'x',
  created_at: '2026-12-26T10:00:00Z',
  sent_at: null,
  failed_at: null
};
const URL = 'https://t.me/home_alerts_bot?start=abc';

type Answers = Record<string, unknown>;

/** The control plane: `answers` by method and path, which a test changes on the way. */
function show(answers: Answers, { mayManage = true } = {}) {
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const what = `${init?.method ?? 'GET'} ${String(url).replace(/^.*\/api/, '')}`;
      if (!what.startsWith('GET')) sent.push(`${what} ${init?.body ?? ''}`.trim());
      const body = (answers[what] ?? {}) as { status?: number };
      return new Response(JSON.stringify(body), { status: body.status ?? 200 });
    })
  );
  const view = renderUI(
    <QueryClientProvider client={createQueryClient()}>
      <TelegramCard mayManage={mayManage} codes />
    </QueryClientProvider>
  );
  return { ...view, sent };
}
const alerts = (telegram: unknown, browsers: unknown[] = []) => ({
  public_key: 'BAAA',
  may_turn_on: true,
  browsers,
  telegram
});

describe('alerts on Telegram', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('connects a bot with its token, the own password and a code', async () => {
    const answers: Answers = {
      'GET /alerts': alerts(null),
      'PUT /alerts/telegram': { status: 400, error: 'x', code: 'telegram_token_refused' }
    };
    const { sent } = show(answers);
    await userEvent.click(await screen.findByRole('button', { name: 'Set up' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link')).toHaveAttribute('href', 'https://t.me/BotFather');
    const connect = within(dialog).getByRole('button', { name: 'Connect' });
    expect(connect).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Token/, { selector: 'input' }), ' 123:abc ');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.type(within(dialog).getByRole('textbox'), '123 456');
    await expectNoAxeViolations(dialog);
    await userEvent.click(connect);
    expect(await within(dialog).findByText(/Invalid token/)).toBeVisible();
    answers['PUT /alerts/telegram'] = { status: 502, error: 'x', code: 'telegram_no_answer' };
    await userEvent.click(connect);
    expect(await within(dialog).findByText(/The server can't reach Telegram/)).toBeVisible();
    answers['PUT /alerts/telegram'] = { telegram: bot };
    answers['GET /alerts'] = alerts(bot);
    await userEvent.click(connect);
    expect(await screen.findByText('@home_alerts_bot')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(sent[0]).toBe('PUT /alerts/telegram {"token":"123:abc","current_password":"secret","totp_code":"123456"}');
  });

  it('links the own chat, once the person says that the account is theirs', async () => {
    const answers: Answers = {
      'GET /alerts': alerts(bot),
      'POST /alerts/telegram/link': { url: URL },
      'GET /alerts/telegram/link': { state: 'waiting', trouble: 'telegram_no_answer' },
      'POST /alerts/telegram/link/confirm': { id: 'alr-1', outcome: 'sent' }
    };
    const { sent, container } = show(answers, { mayManage: false });
    expect(await screen.findByRole('button', { name: 'Connect Telegram account' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove bot' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Connect Telegram account' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('link', { name: 'Open Telegram' })).toHaveAttribute('href', URL);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/The server can't reach Telegram/);
    expect(within(dialog).getByText('Telegram can read the alerts.')).toBeVisible();
    answers['GET /alerts/telegram/link'] = { state: 'came', name: 'Anna', username: 'anna_b' };
    expect(await within(dialog).findByText('Username: @anna_b', {}, { timeout: 4000 })).toBeVisible();
    expect(within(dialog).getByText('Display name: Anna')).toBeVisible();
    await expectNoAxeViolations(dialog);
    answers['GET /alerts'] = alerts(bot, [chat]);
    await userEvent.click(within(dialog).getByRole('button', { name: "Yes, it's mine" }));
    expect(await screen.findByText('Alerts are on in Telegram.')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/^Test message sent/);
    expect(sent[0]).toMatch(/link \{"language":"en","time_zone":"[^"]+"\}$/);
    await expectNoAxeViolations(container);
  });

  it('gives the code up when the account is not theirs, and offers a new one when the time is over', async () => {
    const answers: Answers = {
      'GET /alerts': alerts(bot),
      'POST /alerts/telegram/link': { url: URL },
      'GET /alerts/telegram/link': { state: 'came', name: 'Somebody', username: null }
    };
    const { sent } = show(answers);
    await userEvent.click(await screen.findByRole('button', { name: 'Connect Telegram account' }));
    expect(await screen.findByText('Username: none')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(sent.at(-1)).toBe('DELETE /alerts/telegram/link'));
    expect(screen.queryByRole('dialog')).toBeNull();
    answers['GET /alerts/telegram/link'] = { state: 'none' };
    answers['POST /alerts/telegram/link'] = { url: `${URL}2` };
    await userEvent.click(screen.getByRole('button', { name: 'Connect Telegram account' }));
    expect(await screen.findByRole('button', { name: 'Generate new code' })).toBeInTheDocument();
  });

  it('tries the chat, turns it off, and removes the bot after asking', async () => {
    const answers: Answers = {
      'GET /alerts': alerts({ ...bot, refused: true }, [chat]),
      'POST /alerts/browser/alr-1/trial': { outcome: 'failed' }
    };
    const { sent } = show(answers);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid token/);
    answers['GET /alerts'] = alerts(bot, [chat]);
    await userEvent.click(screen.getByRole('button', { name: 'Send test notification' }));
    expect(await screen.findByText('Test message not delivered.')).toBeInTheDocument();
    answers['GET /alerts'] = alerts(bot);
    await userEvent.click(screen.getByRole('button', { name: 'Turn off notifications on Telegram' }));
    expect(await screen.findByRole('button', { name: 'Connect Telegram account' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Replace token' }));
    expect(await screen.findByRole('link')).toHaveTextContent(/\/token/);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove bot' }));
    answers['DELETE /alerts/telegram'] = { status: 400, error: 'x', code: 'own_password_wrong' };
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove bot' }));
    expect(await within(dialog).findAllByRole('alert')).toHaveLength(1);
    answers['DELETE /alerts/telegram'] = {};
    answers['GET /alerts'] = alerts(null);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove bot' }));
    expect(await screen.findByRole('button', { name: 'Set up' })).toBeInTheDocument();
    expect(sent.at(-1)).toBe('DELETE /alerts/telegram {"current_password":"secret"}');
  });

  it('is not there without a bot for who cannot set one, nor with an older server', async () => {
    const { container, unmount } = show({ 'GET /alerts': alerts(null) }, { mayManage: false });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(container).toHaveTextContent('');
    unmount();
    const { container: old } = show({ 'GET /alerts': alerts(undefined) });
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(old).toHaveTextContent('');
  });
});
