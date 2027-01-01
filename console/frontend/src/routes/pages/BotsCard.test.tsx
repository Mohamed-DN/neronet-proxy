import { QueryClientProvider } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import { createQueryClient } from '../../services/queries/client';
import { expectNoAxeViolations, renderUI } from '../../test/harness';
import { BotsCard } from './BotsCard';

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
      <MemoryRouter>
        <BotsCard mayManage={mayManage} codes />
      </MemoryRouter>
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

describe('the bots of Telegram', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('connects a bot with its token, the own password and a code', async () => {
    const answers: Answers = {
      'GET /alerts': alerts(null),
      'PUT /alerts/telegram': { status: 400, error: 'x', code: 'telegram_token_refused' }
    };
    const { sent } = show(answers);
    await userEvent.click(await screen.findByRole('button', { name: 'Set up: Casa bot' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('link')).toHaveAttribute('href', 'https://t.me/BotFather');
    const connect = within(dialog).getByRole('button', { name: 'Connect' });
    expect(connect).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/^Token/, { selector: 'input' }), ' 123:abc ');
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.type(within(dialog).getByRole('textbox'), '123 456');
    await expectNoAxeViolations(dialog);
    await userEvent.click(connect);
    expect(await within(dialog).findByText(/^This token isn't valid\. Get one/)).toBeVisible();
    answers['PUT /alerts/telegram'] = { status: 502, error: 'x', code: 'telegram_no_answer' };
    await userEvent.click(connect);
    expect(await within(dialog).findByText(/^Couldn't reach Telegram/)).toBeVisible();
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
    expect(await screen.findByRole('button', { name: 'Connect chat: Casa bot' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More actions for Casa bot' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Connect chat: Casa bot' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('link', { name: 'Open Telegram' })).toHaveAttribute('href', URL);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/^Couldn't reach Telegram/);
    expect(within(dialog).getByText('Telegram can read the alerts.')).toBeVisible();
    answers['GET /alerts/telegram/link'] = { state: 'came', name: 'Anna', username: 'anna_b' };
    expect(await within(dialog).findByText('Username: @anna_b', {}, { timeout: 4000 })).toBeVisible();
    expect(within(dialog).getByText('Display name: Anna')).toBeVisible();
    await expectNoAxeViolations(dialog);
    answers['GET /alerts'] = alerts(bot, [chat]);
    await userEvent.click(within(dialog).getByRole('button', { name: "Yes, it's mine" }));
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/^Notification sent/);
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
    await userEvent.click(await screen.findByRole('button', { name: 'Connect chat: Casa bot' }));
    expect(await screen.findByText('Username: none')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(sent.at(-1)).toBe('DELETE /alerts/telegram/link'));
    expect(screen.queryByRole('dialog')).toBeNull();
    answers['GET /alerts/telegram/link'] = { state: 'none' };
    answers['POST /alerts/telegram/link'] = { url: `${URL}2` };
    await userEvent.click(screen.getByRole('button', { name: 'Connect chat: Casa bot' }));
    expect(await screen.findByRole('button', { name: 'Generate new code' })).toBeInTheDocument();
  });

  const more = async (what: string, name = 'Casa bot') => {
    await userEvent.click(await screen.findByRole('button', { name: `More actions for ${name}` }));
    await userEvent.click(screen.getByRole('button', { name: what }));
  };

  it('says that the token ended, tries the chat, unlinks it, and removes the bot after asking', async () => {
    const answers: Answers = {
      'GET /alerts': alerts({ ...bot, refused: true }, [chat]),
      'POST /alerts/browser/alr-1/trial': { outcome: 'failed' }
    };
    const { sent, unmount } = show(answers);
    expect(await screen.findByText('Invalid token')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Replace: Casa bot' }));
    expect(await screen.findByRole('link')).toHaveTextContent(/\/token/);
    unmount();
    answers['GET /alerts'] = alerts(bot, [chat]);
    show(answers);
    await userEvent.click(await screen.findByRole('button', { name: 'Send test notification: Casa bot' }));
    expect(
      await screen.findByText(
        "Test notification not delivered. Check that you haven't blocked the bot in Telegram, then try again."
      )
    ).toBeInTheDocument();
    answers['GET /alerts'] = alerts(bot);
    await more('Disconnect chat');
    expect(await screen.findByRole('button', { name: 'Connect chat: Casa bot' })).toBeInTheDocument();
    await more('Remove');
    answers['DELETE /alerts/telegram'] = { status: 400, error: 'x', code: 'own_password_wrong' };
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/\/revoke and choose @home_alerts_bot/);
    await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await within(dialog).findAllByRole('alert')).toHaveLength(1);
    answers['DELETE /alerts/telegram'] = {};
    answers['GET /alerts'] = alerts(null);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('button', { name: 'Set up: Casa bot' })).toBeInTheDocument();
    expect(sent).toHaveLength(0);
  });

  it('asks before another bot takes the place, and only for the token that was asked about', async () => {
    const other = {
      status: 409,
      error: 'x',
      code: 'telegram_other_bot',
      bots: { now: 'home_alerts_bot', next: 'far_bot' }
    };
    const answers: Answers = { 'GET /alerts': alerts(bot, [chat]), 'PUT /alerts/telegram': other };
    const { sent } = show(answers);
    await more('Replace');
    const dialog = await screen.findByRole('dialog');
    const token = within(dialog).getByLabelText(/^Token/, { selector: 'input' });
    await userEvent.type(token, '1:a');
    await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    expect(await within(dialog).findByText(/^@home_alerts_bot is already set up.*@far_bot/)).toBeVisible();
    await expectNoAxeViolations(dialog);
    await userEvent.type(token, 'b');
    expect(within(dialog).queryByText(/is already set up/)).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
    const yes = await within(dialog).findByRole('button', { name: 'Replace' });
    answers['PUT /alerts/telegram'] = { telegram: bot };
    await userEvent.click(yes);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent.map((what) => what.includes('"replace":true'))).toEqual([false, false, true]);
  });

  it('gives a bot another name, and says when Telegram did not take it', async () => {
    const answers: Answers = {
      'GET /alerts': alerts(bot, [chat]),
      'PUT /alerts/telegram/name': { telegram: { ...bot, name: 'Casa' }, renamed_there: false }
    };
    const { sent } = show(answers);
    await more('Rename');
    const dialog = await screen.findByRole('dialog');
    const field = within(dialog).getByRole('textbox');
    expect(field).toHaveValue('Casa bot');
    await userEvent.clear(field);
    await userEvent.type(field, 'Casa');
    answers['GET /alerts'] = alerts({ ...bot, name: 'Casa' }, [chat]);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/^Renamed in NeroNet only/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Send test notification: Casa' })).toBeInTheDocument();
    expect(sent).toEqual(['PUT /alerts/telegram/name {"name":"Casa"}']);
  });

  describe('with a device outside', () => {
    const outside = (telegram: unknown, watch = {}) => ({
      watch: { name: 'Oracle', state: 'ready', can_write: true, trial: null, ...watch },
      devices: [],
      telegram,
      anybody_hears: true
    });
    const far = { username: 'far_bot', name: null, refused: false, in_use: true, linked: true, doubled: false };
    const FORM = 'https://t.me/newbot/home_alerts_bot/oracle_a1b2c3_bot?name=Oracle';

    it('says before removing that bot that its alerts stop', async () => {
      show({
        'GET /alerts': alerts(bot, [chat]),
        'GET /server-watch': outside({ username: 'far_bot', name: 'Far bot', refused: false, linked: true })
      });
      await more('Remove', 'Far bot');
      expect(await screen.findByRole('dialog')).toHaveTextContent(
        /Far bot will stop sending alerts\. The device keeps/
      );
    });

    it('makes the second bot in Telegram, once the person confirms which', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(bot, [chat]),
        'GET /server-watch': outside(null),
        'POST /server-watch/telegram/make': { status: 409, error: 'x', code: 'telegram_may_not_make' },
        'GET /server-watch/telegram/make': { state: 'waiting' }
      };
      const { sent } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Set up: Oracle bot' }));
      let dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(/Oracle receives this bot's token/);
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      await expectNoAxeViolations(dialog);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Create in Telegram' }));
      expect(await within(dialog).findByText(/@home_alerts_bot can't create other bots yet/)).toBeVisible();
      answers['POST /server-watch/telegram/make'] = { url: FORM };
      await userEvent.click(within(dialog).getByRole('button', { name: 'Create in Telegram' }));
      expect(await screen.findByRole('link', { name: 'Open Telegram' })).toHaveAttribute('href', FORM);
      dialog = screen.getByRole('dialog');
      expect(sent[1]).toBe(
        'POST /server-watch/telegram/make {"name":"Oracle bot","current_password":"secret","totp_code":"123456"}'
      );
      answers['GET /server-watch/telegram/make'] = { state: 'came', username: 'far_bot' };
      expect(await within(dialog).findByText('@far_bot', {}, { timeout: 4000 })).toBeVisible();
      await expectNoAxeViolations(dialog);
      answers['GET /server-watch'] = outside({ ...far, linked: false });
      answers['POST /server-watch/telegram/link'] = { url: 'https://t.me/far_bot?start=abc' };
      answers['GET /server-watch/telegram/link'] = { state: 'waiting' };
      const confirm = 'POST /server-watch/telegram/make/confirm';
      answers[confirm] = {
        status: 409,
        error: 'x',
        code: 'telegram_other_bot',
        bots: { now: 'old_bot', next: 'far_bot' }
      };
      await userEvent.click(within(dialog).getByRole('button', { name: 'Yes, connect' }));
      expect(await within(dialog).findByText(/^@old_bot is already set up/)).toBeVisible();
      delete answers[confirm];
      await userEvent.click(within(dialog).getByRole('button', { name: 'Replace' }));
      dialog = await screen.findByRole('dialog', { name: 'Connect your chat' });
      expect(await within(dialog).findByRole('link', { name: 'Open Telegram' })).toHaveAttribute(
        'href',
        'https://t.me/far_bot?start=abc'
      );
    });

    it('takes a token by hand too, and always while the first bot does not know who asks', async () => {
      const answers: Answers = { 'GET /alerts': alerts(bot, [chat]), 'GET /server-watch': outside(null) };
      const { unmount } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Set up: Oracle bot' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Enter token' }));
      expect(await screen.findByLabelText(/^Token/, { selector: 'input' })).toBeInTheDocument();
      unmount();
      answers['GET /alerts'] = alerts(null);
      show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Set up: Oracle bot' }));
      expect(await screen.findByLabelText(/^Token/, { selector: 'input' })).toBeInTheDocument();
    });

    it('tries it from there, and has it say that there is an alert when asked to', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(bot, [chat]),
        'GET /server-watch': outside(far),
        'POST /server-watch/trial': outside(far, { trial: { sent: 1, of: 1, waiting: false } })
      };
      const { sent, container } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Send test notification: Oracle bot' }));
      expect(await screen.findByRole('status')).toHaveTextContent('Notification sent. Check Telegram.');
      answers['GET /server-watch'] = outside({ ...far, doubled: true });
      await userEvent.click(screen.getByRole('switch', { name: 'Double alert' }));
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Double alert' })).toBeChecked());
      expect(sent).toEqual(['POST /server-watch/trial', 'PUT /server-watch/telegram/double {"on":true}']);
      await expectNoAxeViolations(container);
    });

    it('lists no bot for a device that cannot write to Telegram', async () => {
      show({ 'GET /alerts': alerts(bot, [chat]), 'GET /server-watch': outside(null, { can_write: false }) });
      await screen.findByText('Connected');
      expect(screen.queryByText('Oracle bot')).toBeNull();
      expect(screen.queryByRole('switch')).toBeNull();
    });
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

  describe('of other programs', () => {
    const news = {
      id: 'bot-1',
      name: 'Kuma bot',
      username: 'kuma_bot',
      refused: false,
      linked: true,
      failed: false,
      keys: 2
    };
    const list = (bots: unknown[], fields: object = {}) => ({ bots, may_manage: true, may_link: true, ...fields });

    it('stand in the same list, and are tried, disconnected, renamed, replaced and removed there', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(bot, [chat]),
        'GET /bots': list([news]),
        'POST /bots/bot-1/telegram/try': { outcome: 'sent' }
      };
      const { sent, container } = show(answers);
      expect(await screen.findByText('Alerts from other programs')).toBeVisible();
      expect(screen.getByText('@kuma_bot')).toBeVisible();
      await expectNoAxeViolations(container);
      await userEvent.click(screen.getByRole('button', { name: 'Send test notification: Kuma bot' }));
      expect(await screen.findByRole('status')).toHaveTextContent(/^Notification sent/);
      await more('Disconnect chat', 'Kuma bot');
      await more('Edit', 'Kuma bot');
      let dialog = await screen.findByRole('dialog');
      await userEvent.type(within(dialog).getByRole('textbox'), ' 2');
      answers['PUT /bots/bot-1/telegram/name'] = { status: 400, error: 'x', code: 'invalid_name' };
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      expect(await within(dialog).findByText(/NeroNet, NeroFS and NeroID aren't allowed/)).toBeVisible();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await more('Replace', 'Kuma bot');
      dialog = await screen.findByRole('dialog', { name: 'Replace Kuma bot' });
      expect(within(dialog).queryByRole('textbox', { name: /^Name/ })).toBeNull();
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      answers['PUT /bots/bot-1/telegram'] = { status: 409, error: 'x', code: 'telegram_same_bot' };
      await userEvent.type(within(dialog).getByLabelText(/^Token/, { selector: 'input' }), '2:b');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
      expect(await within(dialog).findByText(/NeroNet already uses this bot/)).toBeVisible();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await more('Remove', 'Kuma bot');
      dialog = await screen.findByRole('dialog', { name: 'Remove Kuma bot?' });
      expect(dialog).toHaveTextContent('2 API keys will stop working.');
      expect(dialog).toHaveTextContent(/@kuma_bot.*\/revoke/);
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      await expectNoAxeViolations(dialog);
      answers['DELETE /bots/bot-1/telegram'] = { status: 400, error: 'x', code: 'second_factor_invalid' };
      await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
      expect(await within(dialog).findByText(/^Wrong code\./)).toBeVisible();
      answers['DELETE /bots/bot-1/telegram'] = { removed: 'bot-1', ended_keys: ['Home', 'Kuma'] };
      answers['GET /bots'] = list([]);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
      await waitFor(() => expect(screen.queryByText('Kuma bot')).toBeNull());
      expect(sent.filter((what) => !what.includes('/name') && !what.startsWith('PUT'))).toEqual([
        'POST /bots/bot-1/telegram/try',
        'DELETE /bots/bot-1/telegram/chat',
        'DELETE /bots/bot-1/telegram {"current_password":"secret","totp_code":"123456"}',
        'DELETE /bots/bot-1/telegram {"current_password":"secret","totp_code":"123456"}'
      ]);
    });

    it('show somebody without rights only what they can do', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(null),
        'GET /bots': list([{ ...news, linked: false }], { may_manage: false }),
        'POST /bots/bot-1/telegram/link': { url: URL },
        'GET /bots/bot-1/telegram/link': { state: 'waiting' }
      };
      const { unmount } = show(answers, { mayManage: false });
      await userEvent.click(await screen.findByRole('button', { name: 'Connect chat: Kuma bot' }));
      expect(await screen.findByRole('link', { name: 'Open Telegram' })).toHaveAttribute('href', URL);
      expect(screen.queryByText('Casa bot')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Add bot' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'More actions for Kuma bot' })).toBeNull();
      unmount();
      answers['GET /bots'] = list([{ ...news, linked: false }], { may_manage: false, may_link: false });
      show(answers, { mayManage: false });
      expect(await screen.findByText('Kuma bot')).toBeVisible();
      expect(screen.queryByRole('button', { name: /Kuma bot/ })).toBeNull();
    });

    it('are added with a token while the first bot does not know who asks, and then the chat is connected', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(null),
        'GET /bots': list([]),
        'POST /bots': { status: 409, error: 'x', code: 'too_many_bots' }
      };
      const { sent } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Add bot' }));
      const dialog = await screen.findByRole('dialog', { name: 'Add bot' });
      const connect = within(dialog).getByRole('button', { name: 'Connect' });
      await userEvent.type(within(dialog).getByLabelText(/^Token/, { selector: 'input' }), '1:a');
      expect(connect).toBeDisabled();
      await userEvent.type(within(dialog).getByRole('textbox', { name: /^Name/ }), ' Kuma bot ');
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      await expectNoAxeViolations(dialog);
      await userEvent.click(connect);
      expect(await within(dialog).findByText("You've reached the limit of 20 bots. Remove one first.")).toBeVisible();
      answers['POST /bots'] = { status: 201, id: 'bot-1' };
      answers['POST /bots/bot-1/telegram/link'] = { url: URL };
      answers['GET /bots/bot-1/telegram/link'] = { state: 'waiting' };
      await userEvent.click(connect);
      expect(await screen.findByRole('dialog', { name: 'Connect your chat' })).toBeInTheDocument();
      expect(sent[1]).toBe(
        'POST /bots {"token":"1:a","name":"Kuma bot","current_password":"secret","totp_code":"123456"}'
      );
    });

    it('are made in Telegram from the first bot when that one is connected', async () => {
      const answers: Answers = {
        'GET /alerts': alerts(bot, [chat]),
        'GET /bots': list([]),
        'POST /bots/make': { url: URL },
        'GET /bots/make': { state: 'came', username: 'kuma_bot' },
        'POST /bots/make/confirm': { id: 'bot-1' },
        'POST /bots/bot-1/telegram/link': { url: `${URL}2` },
        'GET /bots/bot-1/telegram/link': { state: 'waiting' }
      };
      const { sent } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Add bot' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Create separate bot' }));
      const dialog = await screen.findByRole('dialog', { name: 'Add bot' });
      expect(dialog).not.toHaveTextContent(/receives this bot's token/);
      await userEvent.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Kuma bot');
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      await userEvent.click(within(dialog).getByRole('button', { name: 'Create in Telegram' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Yes, connect' }, { timeout: 4000 }));
      expect(await screen.findByRole('dialog', { name: 'Connect your chat' })).toBeInTheDocument();
      expect(sent.slice(0, 2)).toEqual([
        'POST /bots/make {"name":"Kuma bot","current_password":"secret","totp_code":"123456"}',
        'POST /bots/make/confirm {"replace":false}'
      ]);
    });

    it('write through the first bot, under a name of their own', async () => {
      const through = { ...news, name: 'Monitoring', username: null, through_home: true, links: false, keys: 0 };
      const answers: Answers = {
        'GET /alerts': alerts({ ...bot, name: 'Casa bot' }, [chat]),
        'GET /bots': list([]),
        'POST /bots/through-home': { status: 409, error: 'x', code: 'too_many_bots' },
        'PUT /bots/bot-1/telegram/name': { renamed_there: true }
      };
      const { sent, container } = show(answers);
      await userEvent.click(await screen.findByRole('button', { name: 'Add bot' }));
      let dialog = await screen.findByRole('dialog', { name: 'Add bot' });
      await userEvent.type(within(dialog).getByRole('textbox', { name: /^Name/ }), ' Monitoring ');
      await expectNoAxeViolations(dialog);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
      expect(await within(dialog).findByText("You've reached the limit of 20 bots. Remove one first.")).toBeVisible();
      answers['POST /bots/through-home'] = { status: 201, id: 'bot-1' };
      answers['GET /bots'] = list([{ ...through, linked: false }]);
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
      expect(await screen.findByText('Through Casa bot')).toBeVisible();
      expect(screen.getByRole('link', { name: 'Create API key' })).toHaveAttribute('href', '/settings/programs');
      expect(container).not.toHaveTextContent('@null');
      answers['PUT /bots/bot-1/telegram/chat'] = { status: 409, error: 'x', code: 'telegram_link_first' };
      const connect = await screen.findByRole('button', { name: 'Connect chat: Monitoring' });
      await userEvent.click(connect);
      expect(await screen.findByText("First connect your chat to the server's bot.")).toBeVisible();
      answers['PUT /bots/bot-1/telegram/chat'] = { outcome: 'sent' };
      answers['GET /bots'] = list([{ ...through, keys: 1 }]);
      await userEvent.click(connect);
      expect(await screen.findByRole('status')).toHaveTextContent(/^Notification sent/);
      expect(screen.queryByRole('link', { name: 'Create API key' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'More actions for Monitoring' }));
      expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
      dialog = await screen.findByRole('dialog', { name: 'Edit' });
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /^Allow links/ }));
      await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(sent.at(-1)).toBe('PUT /bots/bot-1/telegram/name {"name":"Monitoring","links":true}'));
      await more('Remove', 'Monitoring');
      dialog = await screen.findByRole('dialog', { name: 'Remove Monitoring?' });
      expect(dialog).toHaveTextContent('1 API key will stop working.');
      expect(dialog).not.toHaveTextContent(/revoke/);
    });

    it('speaks of API keys only where there are some', async () => {
      show({
        'GET /alerts': alerts({ ...bot, name: 'Casa bot' }, [chat]),
        'GET /bots': list([{ ...news, name: 'Kuma bot', keys: 0 }])
      });
      await more('Remove', 'Kuma bot');
      const dialog = await screen.findByRole('dialog', { name: 'Remove Kuma bot?' });
      expect(dialog).toHaveTextContent(/send \/revoke/);
      expect(dialog).not.toHaveTextContent(/API key/);
    });

    it('connect one that is there already, with a code that it sends', async () => {
      const through = { ...news, name: 'Monitoring', username: null, through_home: true, links: false, keys: 0 };
      const answers: Answers = {
        'GET /alerts': alerts({ ...bot, name: 'Casa bot' }, [chat]),
        'GET /bots': list([through]),
        'POST /bots/bot-1/telegram/sender': { status: 400, error: 'x', code: 'invalid_bot_name' }
      };
      const { sent } = show(answers);
      await more('Connect existing bot', 'Monitoring');
      const dialog = await screen.findByRole('dialog', { name: 'Connect a bot to Monitoring' });
      await userEvent.type(within(dialog).getByRole('textbox', { name: /^Bot username/ }), '@kuma_bot');
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      const next = within(dialog).getByRole('button', { name: 'Continue' });
      await userEvent.click(next);
      expect(await within(dialog).findByText(/^Enter a bot's username/)).toBeVisible();
      answers['POST /bots/bot-1/telegram/sender'] = { status: 409, error: 'x', code: 'telegram_same_bot' };
      await userEvent.click(next);
      expect(await within(dialog).findByText(/already/)).toBeVisible();
      answers['POST /bots/bot-1/telegram/sender'] = { code: 'nnb_abc', to: 'home_alerts_bot' };
      answers['GET /bots/bot-1/telegram/sender'] = { state: 'waiting' };
      await userEvent.click(next);
      expect(await screen.findByText('nnb_abc')).toBeVisible();
      expect(screen.getByText(/^Within 10 minutes, have @kuma_bot send @home_alerts_bot/)).toBeVisible();
      await expectNoAxeViolations(screen.getByRole('dialog'));
      answers['GET /bots/bot-1/telegram/sender'] = { state: 'came', username: 'kuma_bot', number: '42' };
      expect(await screen.findByText('@kuma_bot (42)', {}, { timeout: 4000 })).toBeVisible();
      answers['GET /bots'] = list([{ ...through, sender_name: 'kuma_bot' }]);
      await userEvent.click(screen.getByRole('button', { name: 'Yes, connect' }));
      expect(await screen.findByText('@kuma_bot')).toBeVisible();
      expect(sent.slice(-2)).toEqual([
        'POST /bots/bot-1/telegram/sender {"username":"@kuma_bot","current_password":"secret","totp_code":"123456"}',
        'POST /bots/bot-1/telegram/sender/confirm {"replace":false}'
      ]);
      answers['GET /bots'] = list([through]);
      await more('Disconnect @kuma_bot', 'Monitoring');
      await waitFor(() => expect(screen.queryByText('@kuma_bot')).toBeNull());
      expect(sent.at(-1)).toBe('DELETE /bots/bot-1/telegram/sender');
    });

    it('take commands from whoever allows them for themselves', async () => {
      const computers = [{ id: 'svc-1', name: 'Study' }];
      const answers: Answers = {
        'GET /alerts': alerts({ ...bot, name: 'Casa bot' }, [chat]),
        'GET /bots': list([]),
        'GET /bots/commands': { linked: true, mine: null, computers, others: ['bruno'] },
        'PUT /bots/commands': { status: 502, error: 'x', code: 'telegram_no_answer' }
      };
      const { sent } = show(answers);
      await more('Commands');
      const dialog = await screen.findByRole('dialog', { name: 'Commands for Casa bot' });
      expect(within(dialog).getByText(/Turn on two-step verification in Telegram/)).toBeVisible();
      expect(within(dialog).queryByRole('button', { name: 'Turn off' })).toBeNull();
      const save = within(dialog).getByRole('button', { name: 'Save' });
      await userEvent.type(within(dialog).getByLabelText(/password/i, { selector: 'input' }), 'secret');
      await userEvent.type(within(dialog).getByLabelText(/code/i, { selector: 'input' }), '123456');
      expect(save).toBeDisabled();
      for (const name of ['See the network status', 'Wake Study']) {
        await userEvent.click(within(dialog).getByRole('checkbox', { name }));
      }
      await expectNoAxeViolations(dialog);
      await userEvent.click(save);
      expect(await within(dialog).findByText(/^Couldn't save\. /)).toBeVisible();
      answers['PUT /bots/commands'] = {};
      answers['GET /bots/commands'] = {
        linked: true,
        mine: { may: ['status'], wake: ['svc-1'], expires_at: '2027-03-28T10:00:00Z' },
        computers,
        others: ['bruno']
      };
      await userEvent.click(save);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent.at(-1)).toBe(
        'PUT /bots/commands {"may":["status"],"wake":["svc-1"],"days":90,"current_password":"secret","totp_code":"123456"}'
      );
      await more('Commands');
      expect(await screen.findByText(/^On until .*28/)).toBeVisible();
      expect(screen.getByRole('checkbox', { name: 'Wake Study' })).toBeChecked();
      expect(screen.getByRole('checkbox', { name: 'See the devices' })).not.toBeChecked();
      await userEvent.click(screen.getByRole('button', { name: 'Turn off' }));
      await waitFor(() => expect(sent.at(-1)).toBe('DELETE /bots/commands'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await more('Commands');
      expect(await screen.findByText(/^Also on for: bruno/)).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Turn off for everyone' }));
      await waitFor(() => expect(sent.at(-1)).toBe('DELETE /bots/commands/everybody'));
    });

    it('are not spoken of by an older server', async () => {
      show({ 'GET /alerts': alerts(bot, [chat]), 'GET /bots': { status: 404, error: 'x' } });
      expect(await screen.findByText('Connected')).toBeVisible();
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/\/bots$/), expect.anything()));
      expect(screen.queryByRole('button', { name: 'Add bot' })).toBeNull();
      expect(screen.queryByText('Alerts from other programs')).toBeNull();
    });
  });
});
