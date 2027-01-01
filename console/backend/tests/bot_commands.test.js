// Commands through the bot of the server, and bots that write to it (ADR 0103): who may ask for what, what a button does and when, what
// ends it all, and that nothing a stranger or another bot writes does anything.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const BotCommands = require('../services/BotCommands');
const BotMessages = require('../services/BotMessages');
const BotReader = require('../services/BotReader');
const BotSenders = require('../services/BotSenders');
const ConnectWake = require('../services/ConnectWake');
const TelegramBot = require('../services/TelegramBot');
const TotpService = require('../services/TotpService');
const logger = require('../utils/logger');

const ORG = 'org-cmd';
const OTHER = 'org-cmd-other';
const HOME = `7200000001:${'H'.repeat(35)}`;
const CHATS = { boss: 501, admin: 502, stranger: 503 };
const SENDER = { id: 7300000001, is_bot: true, username: 'kuma_bot' };
const NAS = { id: 'node-cmd-NAS', node_capabilities: ['lan-share-v1', 'lan-wake-v1', 'lan-wake-now-v1'] };
const own = { current_password: OWN_PASSWORD };
const FOOT = /\n\nNeroNet (non chiede mai|never asks).*$/;

describe('the bot of the server', () => {
  let db;
  let pool;
  let app;
  let asked;
  let inbox;
  let instead;
  let updates = 0;
  let messages = 1000;
  let seen = 0;
  const as = {};
  const people = {};
  const lines = [];
  const loud = {};

  const telegram = async (url, options) => {
    const [, token, method] = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    const body = JSON.parse(options.body);
    const say = (result) => new Response(JSON.stringify({ ok: true, result }));
    const code = (await instead[method]?.(body)) ?? (token === HOME ? null : 401);
    if (code) return new Response(JSON.stringify({ ok: false, error_code: code }), { status: code });
    asked.push({ method, ...body });
    if (method === 'getMe') return say({ id: Number(token.split(':')[0]), username: 'home_bot' });
    if (method === 'getWebhookInfo') return say({ url: '' });
    if (method === 'getUpdates') return say(inbox.filter((u) => u.update_id >= body.offset).slice(0, body.limit));
    if (method === 'createForumTopic') return say({ message_thread_id: 77 });
    if (method === 'sendMessage') return say({ message_id: ++messages });
    return say(true);
  };
  const call = (who, method, where, body) =>
    request(app)[method](`/api${where}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const ok = async (...args) => {
    const res = await call(...args);
    assert.ok(res.status < 300, `${args.slice(0, 3)}: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const rested = () => pool.query("UPDATE telegram_bot SET reading_until = NOW() - INTERVAL '1 second'");
  const from = (id) => ({ chat: { id, type: 'private' }, from: { id, first_name: 'Anna' } });
  const writes = (chat, text, more) =>
    inbox.push({ update_id: ++updates, message: { message_id: ++messages, ...from(chat), text, ...more } });
  /** The bot reads once; answers what was asked of Telegram meanwhile. */
  const reads = async () => {
    await rested();
    asked = [];
    await BotReader.step(0);
    return asked.filter((one) => !['getUpdates', 'setMyCommands', 'deleteMyCommands'].includes(one.method));
  };
  const answers = async (chat, text, more) => {
    writes(chat, text, more);
    return (await reads()).filter((one) => one.method === 'sendMessage').map((one) => one.text.replace(FOOT, ''));
  };
  const link = async (who, chat = CHATS[who], language = 'it') => {
    const { url } = await ok(who, 'post', '/alerts/telegram/link', { language, time_zone: 'Europe/Rome' });
    writes(chat, `/start ${new URL(url).searchParams.get('start')}`);
    await rested();
    assert.equal((await ok(who, 'get', '/alerts/telegram/link')).state, 'came');
    await ok(who, 'post', '/alerts/telegram/link/confirm');
    BotCommands.forget();
  };
  const everything = { may: ['status', 'devices', 'alerts'], wake: ['svc-cmd-Files'], days: 90 };
  const allow = (who, wanted = everything) => {
    BotCommands.forget();
    return call(who, 'put', '/bots/commands', { ...wanted, ...own });
  };
  const allowed = async (who, wanted) => {
    await rested();
    const res = await allow(who, wanted);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    asked = [];
    return res.body;
  };
  const press = (chat, message, data, more = {}) =>
    inbox.push({
      update_id: ++updates,
      callback_query: {
        id: String(updates),
        from: { id: chat },
        data,
        message: { message_id: message, chat: { id: chat, type: 'private' } },
        ...more
      }
    });
  /** Asks to wake the one computer: the number of the question and its two buttons. */
  const question = async (chat = CHATS.boss) => {
    writes(chat, '/wake');
    const [sent] = (await reads()).filter((one) => one.reply_markup);
    assert.ok(sent, 'a question');
    const [[no, yes]] = sent.reply_markup.inline_keyboard;
    return {
      message: messages,
      no: no.callback_data,
      yes: yes.callback_data,
      text: sent.text,
      labels: [no.text, yes.text]
    };
  };
  const edited = (all) => all.filter((one) => one.method === 'editMessageText').map((one) => one.text);
  const woken = () => ConnectWake.askedOf(NAS);
  const count = async (table) => (await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`)).rows[0].n;
  const events = async (type) =>
    (
      await pool.query('SELECT message FROM audit_events WHERE event_type = $1 AND id > $2 ORDER BY id', [type, seen])
    ).rows.map((one) => one.message);

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query('INSERT INTO organizations (id, name, slug) VALUES ($1, $1, $1)', [org]);
    }
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden)
       VALUES ('cmp-cmd-hidden', $1, 'hidden', 'hidden', TRUE)`,
      [ORG]
    );
    TelegramBot.setFetch(telegram);
    for (const level of ['info', 'warn', 'error', 'debug']) {
      loud[level] = logger[level];
      logger[level] = (...said) => lines.push(said.map(String).join(' '));
    }
  });

  beforeEach(async () => {
    [asked, inbox, instead] = [[], [], {}];
    await settleAuditWrites();
    seen = (await pool.query('SELECT COALESCE(MAX(id), 0) AS last FROM audit_events')).rows[0].last;
    lines.length = 0;
    BotCommands.forget();
    BotSenders.forget();
    for (const table of ['bots', 'telegram_bot', 'alert_browsers', 'alerts_told', 'services', 'nodes', 'bot_heard']) {
      await pool.query(`DELETE FROM ${table}`);
    }
    await pool.query("DELETE FROM users WHERE id LIKE 'usr-cmd-%'");
    for (const [who, org, role, inside] of [
      ['boss', ORG, 'super-admin', 'owner'],
      ['admin', ORG, 'user', 'admin'],
      ['member', ORG, 'user', 'member'],
      ['stranger', OTHER, 'user', 'admin']
    ]) {
      const id = `usr-cmd-${who}`;
      await pool.query(
        'INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $3, $4, $5)',
        [id, `cmd-${who}`, OWN_PASSWORD_HASH, role, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-cmd-${who}`,
        id,
        org,
        inside
      ]);
      people[who] = { id, username: `cmd-${who}`, role, organization_id: org };
      as[who] = await issueConsoleTestToken(people[who]);
    }
    await makeAccountsLongStanding(pool);
    for (const [name, n, compartment, heard, org] of [
      ['NAS', 1, null, 5, ORG],
      ['Phone', 2, null, 3600, ORG],
      ['Secret', 3, 'cmp-cmd-hidden', 5, ORG],
      ['Foreign', 4, null, 5, OTHER]
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, compartment_id,
                            last_heartbeat, lan_networks, node_capabilities)
         VALUES ('node-cmd-' || $1::text, $2, $1::text, $3, $4, 'CmdKey-' || $1::text, 'CLIENT_ORIGIN', 'usr-cmd-boss', $5,
                 NOW() - make_interval(secs => $6), '{192.168.7.0/24}', $7)`,
        [name, org, `100.64.85.${n}`, `fd00:85::${n}`, compartment, heard, NAS.node_capabilities]
      );
    }
    for (const [name, node, port, org, state] of [
      ['Files', 'NAS', 445, ORG, 'no_answer'],
      ['Hidden', 'Secret', 446, ORG, 'answers'],
      ['Elsewhere', 'Foreign', 445, OTHER, 'answers']
    ]) {
      await pool.query(
        `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port, lan_host, lan_port, wake, lan_state,
                               lan_wakes, dns_label)
         VALUES ('svc-cmd-' || $1::text, $2, 'node-cmd-' || $3::text, $1::text, 'web', 'TCP', $4, '192.168.7.20', 445, TRUE, $5, TRUE,
                 'cmd-' || lower($1::text))`,
        [name, org, node, port, state]
      );
    }
    await ok('boss', 'put', '/alerts/telegram', { token: HOME, ...own });
  });

  after(async () => {
    TelegramBot.setFetch(null);
    Object.assign(logger, loud);
    await settleAuditWrites();
    await closeValkey();
    await db.cleanup();
  });

  describe('what people allow for themselves', () => {
    it('needs their own chat, their password, and only what they may see', async () => {
      assert.equal((await allow('boss')).body.code, 'telegram_link_first');
      await link('boss');
      for (const [body, status, code] of [
        [{ ...everything }, 400, 'own_password_needed'],
        [{ ...everything, current_password: 'wrong' }, 400, 'own_password_wrong'],
        [{ ...everything, ...own, may: ['status', 'shutdown'] }, 400, 'invalid_request'],
        [{ ...everything, ...own, may: ['status', 'status'] }, 400, 'invalid_request'],
        [{ ...everything, ...own, may: [], wake: [] }, 400, 'invalid_request'],
        [{ ...everything, ...own, days: 366 }, 400, 'invalid_request'],
        [{ ...everything, ...own, wake: ['svc-cmd-Hidden'] }, 400, 'no_such_computer'],
        [{ ...everything, ...own, wake: ['svc-cmd-Elsewhere'] }, 400, 'no_such_computer'],
        [{ ...everything, ...own, wake: ['svc-cmd-none'] }, 400, 'no_such_computer']
      ]) {
        await rested();
        const res = await call('boss', 'put', '/bots/commands', body);
        assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(body));
      }
      assert.equal(await count('bot_commands'), 0);
      assert.equal((await call('member', 'get', '/bots/commands')).status, 403);
      assert.equal((await call('member', 'put', '/bots/commands', { ...everything, ...own })).status, 403);

      const shown = await allowed('boss');
      assert.deepEqual(shown.mine.may, everything.may);
      assert.deepEqual(shown.mine.wake, everything.wake);
      assert.deepEqual(
        [shown.linked, shown.computers, shown.others],
        [true, [{ id: 'svc-cmd-Files', name: 'Files' }], []]
      );
      const theirs = await ok('admin', 'get', '/bots/commands');
      assert.deepEqual([theirs.linked, theirs.mine, theirs.others], [false, null, undefined], 'each for themselves');
      assert.deepEqual(await events('TELEGRAM_COMMANDS_ALLOWED'), [
        'cmd-boss can use these commands in Telegram for 90 days: /status, /devices, /alerts, /wake Files'
      ]);
    });

    it('asks for a code where there is an authenticator, and tells the person by the other ways', async () => {
      await link('boss');
      const setup = await ok('boss', 'post', '/auth/mfa/setup', own);
      const code = (n) => TotpService.generateTotp(setup.secret, { time: Date.now() + n * 30_000 });
      await ok('boss', 'post', '/auth/mfa/verify', { code: code(0) });
      as.boss = await issueConsoleTestToken(people.boss);
      await rested();
      assert.equal((await allow('boss')).body.code, 'second_factor_required');
      assert.equal(await count('bot_commands'), 0);
      await rested();
      const res = await call('boss', 'put', '/bots/commands', { ...everything, ...own, totp_code: code(1) });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const { rows } = await pool.query(AlertService.OPEN, [true, AlertService.EXIT_ROLES]);
      assert.deepEqual(
        rows.filter((one) => one.kind === 'commands').map((one) => one.about),
        [people.boss.id]
      );
    });

    it('asks for that code to connect a bot too, and takes it once', async () => {
      await link('boss');
      const { id } = await ok('boss', 'post', '/bots/through-home', { name: 'Monitoring' });
      const setup = await ok('boss', 'post', '/auth/mfa/setup', own);
      const code = (n) => TotpService.generateTotp(setup.secret, { time: Date.now() + n * 30_000 });
      await ok('boss', 'post', '/auth/mfa/verify', { code: code(0) });
      as.boss = await issueConsoleTestToken(people.boss);
      const start = (more) =>
        call('boss', 'post', `/bots/${id}/telegram/sender`, { username: '@kuma_bot', ...own, ...more });
      assert.equal((await start()).body.code, 'second_factor_required');
      assert.equal(await count('bot_senders_waiting'), 0);
      const fresh = { totp_code: code(1) };
      const res = await start(fresh);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await start(fresh)).body.code, 'second_factor_invalid');
    });

    it('ends with the chat, the bot, the role and the account, and does not come back', async () => {
      const ends = {
        'the chat is disconnected': async () => {
          const { browsers } = await ok('boss', 'get', '/alerts');
          await ok('boss', 'delete', `/alerts/browser/${browsers[0].id}`);
        },
        'another chat takes its place': () => link('boss', 599),
        'the role is lost': () => pool.query("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-cmd-admin'"),
        'the account is blocked': () => pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-cmd-admin'"),
        'the bot is removed': () => ok('boss', 'delete', '/alerts/telegram', own)
      };
      for (const [how, end] of Object.entries(ends)) {
        const who = /role|account/.test(how) ? 'admin' : 'boss';
        await link(who);
        await allowed(who);
        assert.equal(await count('bot_commands'), 1);
        await end();
        assert.equal(await count('bot_commands'), 0, how);
        assert.equal(await count('bot_wakes'), 0, how);
        await pool.query("UPDATE memberships SET role = 'admin' WHERE user_id = 'usr-cmd-admin'");
        await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-cmd-admin'");
        assert.equal(await count('bot_commands'), 0, `${how}, and it was put right again`);
        as[who] = await issueConsoleTestToken(people[who]);
      }
    });

    it('ends for whoever had the chat before, when another account links it', async () => {
      await link('boss');
      await allowed('boss');
      await link('admin', CHATS.boss);
      assert.equal(await count('bot_commands'), 0);
      assert.match((await answers(CHATS.boss, '/status'))[0] ?? '', /^$/, 'nobody reads without commands');
    });
  });

  describe('what it answers', () => {
    beforeEach(async () => {
      await link('boss');
      await allowed('boss');
    });

    it('says what was allowed, and nothing of what is hidden', async () => {
      assert.deepEqual(await answers(CHATS.boss, '/status'), [
        'Dispositivi connessi: 1 di 2\nAvvisi attivi: 0\nFiles: non risponde'
      ]);
      assert.deepEqual(await answers(CHATS.boss, '/devices@home_bot'), ['Connessi:\nNAS\n\nNon connessi:\nPhone']);
      assert.deepEqual(await answers(CHATS.boss, '/alerts'), ['Nessun avviso attivo.']);
      const [help] = await answers(CHATS.boss, '/help');
      for (const one of ['/status', '/devices', '/alerts', '/wake', '/disable']) assert.ok(help.includes(one), help);
      const { rows } = await pool.query('SELECT last_used_on = CURRENT_DATE AS today FROM bot_commands');
      assert.deepEqual(rows, [{ today: true }]);
    });

    it('answers in the topic where it was asked, and leaves out addresses in names', async () => {
      await pool.query("UPDATE nodes SET name = 'evil.example.com/login' WHERE id = 'node-cmd-Phone'");
      writes(CHATS.boss, '/devices', { message_thread_id: 12 });
      const [sent] = await reads();
      assert.equal(sent.message_thread_id, 12);
      assert.match(sent.text, /\[link\]/);
    });

    it('does only what this person ticked', async () => {
      await allowed('boss', { may: ['status'], wake: [], days: 30 });
      for (const one of ['/devices', '/alerts', '/wake']) {
        assert.match((await answers(CHATS.boss, one))[0], /^Comando non consentito/, one);
      }
      await link('admin');
      assert.match((await answers(CHATS.admin, '/status'))[0], /^Comando non consentito/, 'linked, but nothing ticked');
      await pool.query(
        "UPDATE bot_commands SET created_at = NOW() - INTERVAL '31 days', expires_at = NOW() + INTERVAL '1 second'"
      );
      assert.equal((await answers(CHATS.boss, '/status')).length, 1);
      await pool.query("UPDATE bot_commands SET expires_at = NOW() - INTERVAL '1 second'");
      await rested();
      asked = [];
      writes(CHATS.boss, '/status');
      await TelegramBot.listen(TelegramBot.SERVER);
      assert.match(
        asked.find((one) => one.method === 'sendMessage').text,
        /^Comando non consentito/,
        'the time is over'
      );
    });

    it('is silent to strangers, groups, other bots, and what was forwarded or edited', async () => {
      for (const more of [
        { ...from(999) },
        { chat: { id: -5, type: 'group' } },
        { from: { id: 999 } },
        { from: { id: CHATS.boss, is_bot: true, username: 'x_bot' } },
        { forward_origin: { type: 'user' } },
        { via_bot: { id: 5 } },
        { sender_chat: { id: -7 } }
      ]) {
        assert.deepEqual(await answers(CHATS.boss, '/status', more), [], JSON.stringify(more));
      }
      inbox.push({ update_id: ++updates, edited_message: { message_id: 1, ...from(CHATS.boss), text: '/status' } });
      inbox.push({ update_id: ++updates, channel_post: { message_id: 1, ...from(CHATS.boss), text: '/status' } });
      assert.deepEqual(await reads(), []);
      for (const text of ['status', '/status now', '/shutdown', ' /status', '/start x', 'my password is x']) {
        assert.deepEqual(await answers(CHATS.boss, text), [], text);
      }
      assert.ok(!lines.join('\n').includes('my password'), 'no text in the log');
      assert.ok(!lines.join('\n').includes(HOME));
    });

    it('stops answering who writes too fast', async () => {
      for (let i = 0; i < 14; i++) writes(CHATS.boss, '/alerts');
      assert.equal((await reads()).length, 10);
    });

    it('does not do what waited while nobody read, except ending', async () => {
      const waited = async () => {
        await pool.query("UPDATE telegram_bot SET reading_until = NOW() - INTERVAL '5 minutes'");
        asked = [];
        await BotReader.step(0);
        return asked.filter((one) => one.method === 'sendMessage').map((one) => one.text.replace(FOOT, ''));
      };
      for (let i = 0; i < 25; i++) writes(CHATS.boss, '/wake');
      assert.deepEqual(await waited(), ['NeroNet non era disponibile. Invia di nuovo il comando.']);
      assert.equal(await count('bot_orders'), 0);
      assert.deepEqual(await answers(CHATS.boss, '/alerts'), ['Nessun avviso attivo.'], 'the next one counts');
      BotCommands.forget();
      writes(CHATS.boss, '/disable');
      assert.match((await waited())[0], /^Tutti i comandi sono disattivati/);
      assert.equal(await count('bot_commands'), 0);
    });

    it('ends for everybody with /disable, tells the others, and nobody turns it on from there', async () => {
      await link('admin', CHATS.admin, 'en');
      await allowed('admin');
      const { yes, message } = await question(CHATS.boss);
      writes(CHATS.admin, '/disable');
      press(CHATS.boss, message, yes);
      const all = await reads();
      const texts = all
        .filter((one) => one.method === 'sendMessage')
        .map((one) => [one.chat_id, one.text.replace(FOOT, '')]);
      assert.deepEqual(texts, [
        [CHATS.boss, 'I comandi in questa chat sono stati disattivati da cmd-admin. Per riattivarli apri NeroNet.'],
        [CHATS.admin, 'All commands are off. To turn them on again, open NeroNet.']
      ]);
      assert.deepEqual(await woken(), [], 'a press after it does nothing');
      assert.equal(await count('bot_commands'), 0);
      assert.deepEqual(await events('TELEGRAM_COMMANDS_ENDED'), [
        'Commands in Telegram ended by cmd-admin in Telegram, of: cmd-admin, cmd-boss'
      ]);
    });
  });

  describe('waking', () => {
    beforeEach(async () => {
      await link('boss');
      await allowed('boss');
    });

    it('asks once, wakes once, and writes it down', async () => {
      const { message, yes, text, labels } = await question();
      assert.match(text, /^Accendere Files\?/);
      assert.deepEqual(labels, ['Annulla', 'Accendi Files']);
      assert.deepEqual(await woken(), [], 'a question wakes nothing');
      assert.ok(yes.length <= 64);
      press(CHATS.boss, message, yes);
      press(CHATS.boss, message, yes);
      const [first, second] = edited(await reads());
      assert.match(first, /^Richiesta di accensione inviata a Files/);
      assert.match(second, /^Richiesta scaduta/);
      assert.deepEqual(await ConnectWake.askedOf({ ...NAS, id: 'node-cmd-Phone' }), [], 'only the device beside it');
      assert.deepEqual(await woken(), [445]);
      assert.deepEqual(await woken(), [], 'told once');
      assert.deepEqual(await events('TELEGRAM_WAKE'), ['Files woken by cmd-boss in Telegram']);
    });

    it('takes ten presses at the same moment for one', async () => {
      const { message, yes } = await question();
      const [bot] = (await pool.query('SELECT * FROM telegram_bot')).rows;
      const one = {
        id: 'x',
        from: { id: CHATS.boss },
        data: yes,
        message: { message_id: message, chat: { id: CHATS.boss, type: 'private' } }
      };
      asked = [];
      await Promise.all(Array.from({ length: 10 }, () => BotCommands.pressed(bot, one)));
      assert.equal(edited(asked).filter((text) => /inviata/.test(text)).length, 1);
      assert.equal((await events('TELEGRAM_WAKE')).length, 1);
    });

    it('is not spent by a press that is not right, one condition at a time', async () => {
      const { message, yes } = await question();
      await link('admin');
      await allowed('admin');
      for (const [chat, at, data, more] of [
        [CHATS.admin, message, yes],
        [999, message, yes],
        [CHATS.boss, message + 1, yes],
        [CHATS.boss, message, `y:${'A'.repeat(22)}`],
        [CHATS.boss, message, yes.slice(0, -1)],
        [CHATS.boss, message, yes, { from: { id: CHATS.admin } }],
        [CHATS.boss, message, yes, { from: { id: CHATS.boss, is_bot: true } }],
        [CHATS.boss, message, yes, { message: { message_id: message, chat: { id: CHATS.boss, type: 'group' } } }],
        [CHATS.boss, message, yes, { message: undefined }]
      ]) {
        press(chat, at, data, more);
        await reads();
        assert.deepEqual(await woken(), [], JSON.stringify([chat, at, data, more]));
      }
      press(CHATS.boss, message, yes);
      await reads();
      assert.deepEqual(await woken(), [445], 'the right one still counts');
    });

    it('is over after two minutes, after a no, after a new question, and with the tick', async () => {
      const over = {
        time: () => pool.query("UPDATE bot_orders SET expires_at = NOW() - INTERVAL '1 second'"),
        no: async ({ message, no }) => {
          press(CHATS.boss, message, no);
          assert.deepEqual(edited(await reads()), ['Annullato.']);
        },
        again: () => question(),
        tick: () => pool.query('DELETE FROM bot_wakes'),
        role: () => pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-cmd-boss'"),
        service: () => pool.query("UPDATE services SET wake = FALSE WHERE id = 'svc-cmd-Files'"),
        hidden: () => pool.query("UPDATE nodes SET compartment_id = 'cmp-cmd-hidden' WHERE id = 'node-cmd-NAS'"),
        gone: () => pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '1 hour' WHERE id = 'node-cmd-NAS'")
      };
      for (const [how, end] of Object.entries(over)) {
        BotCommands.forget();
        await pool.query('DELETE FROM bot_orders');
        const one = await question();
        await end(one);
        press(CHATS.boss, one.message, one.yes);
        await rested();
        await TelegramBot.listen(TelegramBot.SERVER);
        assert.deepEqual(await woken(), [], how);
        await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-cmd-boss'");
        await pool.query("UPDATE services SET wake = TRUE WHERE id = 'svc-cmd-Files'");
        await pool.query("UPDATE nodes SET compartment_id = NULL, last_heartbeat = NOW() WHERE id = 'node-cmd-NAS'");
        await allowed('boss');
      }
      assert.deepEqual(await events('TELEGRAM_WAKE'), []);
    });

    it('wakes nothing when it cannot be written down', async () => {
      const { message, yes } = await question();
      await pool.query(`CREATE FUNCTION no_record() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN IF NEW.event_type = 'TELEGRAM_WAKE' THEN RAISE EXCEPTION 'full'; END IF; RETURN NEW; END $$`);
      await pool.query(
        'CREATE TRIGGER no_record BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION no_record()'
      );
      try {
        press(CHATS.boss, message, yes);
        await reads();
      } finally {
        await pool.query('DROP TRIGGER no_record ON audit_events');
        await pool.query('DROP FUNCTION no_record()');
      }
      assert.deepEqual(await woken(), []);
    });

    it('is over when the person stops running the organisation, also where no trigger saw it', async () => {
      await link('admin');
      await allowed('admin');
      const { message, yes } = await question(CHATS.admin);
      await pool.query('ALTER TABLE memberships DISABLE TRIGGER bot_commands_member');
      try {
        await pool.query("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-cmd-admin'");
      } finally {
        await pool.query('ALTER TABLE memberships ENABLE TRIGGER bot_commands_member');
      }
      assert.equal(await count('bot_orders'), 1);
      press(CHATS.admin, message, yes);
      assert.match(edited(await reads())[0], /scaduta/);
      assert.deepEqual(await woken(), []);
      assert.deepEqual(await events('TELEGRAM_WAKE'), []);
    });

    it('is told to the device only while somebody still waits for it', async () => {
      const { message, yes } = await question();
      press(CHATS.boss, message, yes);
      await reads();
      await pool.query("UPDATE bot_orders SET confirmed_at = NOW() - INTERVAL '1 minute'");
      assert.deepEqual(await woken(), []);
      assert.deepEqual(await woken(), []);
    });

    it('lets one choose among several, and answers for a hidden one as for none', async () => {
      await pool.query(
        `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port, lan_host, lan_port, wake, lan_wakes, dns_label)
         VALUES ('svc-cmd-Desk', $1, 'node-cmd-NAS', 'Desk', 'web', 'TCP', 3389, '192.168.7.30', 3389, TRUE, TRUE, 'cmd-desk')`,
        [ORG]
      );
      await allowed('boss', { ...everything, wake: ['svc-cmd-Files', 'svc-cmd-Desk'] });
      writes(CHATS.boss, '/wake');
      const [sent] = await reads();
      const choices = sent.reply_markup.inline_keyboard.flat();
      assert.deepEqual(
        choices.map((one) => one.text),
        ['Desk', 'Files']
      );
      press(CHATS.boss, messages, choices[0].callback_data);
      const [ask] = (await reads()).filter((one) => one.reply_markup);
      assert.match(ask.text, /^Accendere Desk\?/);
      const said = [];
      for (const id of ['svc-cmd-Hidden', 'svc-cmd-none']) {
        press(CHATS.boss, messages, `w:${id}`);
        said.push(edited(await reads()));
      }
      assert.deepEqual(said[0], said[1]);
      assert.equal(said[0].length, 1);
      await allowed('boss');
      press(CHATS.boss, messages, 'w:svc-cmd-Desk');
      const all = await reads();
      assert.match(edited(all)[0], /^Comando non consentito/, 'there, and not ticked');
      assert.ok(!all.some((one) => one.reply_markup));
    });

    it('asks no more than six times in ten minutes', async () => {
      for (let i = 0; i < 6; i++) {
        BotCommands.forget();
        await question();
      }
      assert.deepEqual(await answers(CHATS.boss, '/wake'), ['Troppe richieste. Riprova tra 10 minuti.']);
    });
  });

  describe('reading', () => {
    const polls = () => asked.filter((one) => one.method === 'getUpdates');

    it('happens only while somebody needs it, and by one server at a time', async () => {
      await link('boss');
      await rested();
      asked = [];
      await BotReader.step(0);
      assert.equal(polls().length, 0, 'nobody has commands');
      await allowed('boss');
      await rested();
      asked = [];
      await Promise.all([BotReader.step(0), BotReader.step(0), BotReader.step(0)]);
      assert.equal(polls().length, 1);
      assert.deepEqual(polls()[0].allowed_updates, ['message', 'managed_bot', 'callback_query']);
      await pool.query("UPDATE telegram_bot SET reading_until = NOW() + INTERVAL '3 days'");
      await BotReader.step(0);
      assert.equal(polls().length, 2, 'a clock that was wrong locks nobody out');
    });

    it('gives the same message again after a stop, and leaves its place to another that took over', async () => {
      await link('boss');
      await allowed('boss');
      writes(CHATS.boss, '/alerts');
      instead.sendMessage = async () => {
        await pool.query("UPDATE telegram_bot SET reading_until = NOW() + INTERVAL '30 seconds'");
        return null;
      };
      writes(CHATS.boss, '/alerts');
      const before = (await pool.query('SELECT next_update FROM telegram_bot')).rows[0].next_update;
      const said = await reads();
      const { rows } = await pool.query('SELECT next_update FROM telegram_bot');
      assert.equal(rows[0].next_update, before, 'who lost the row does not move its place');
      assert.equal(said.filter((one) => one.method === 'sendMessage').length, 1, 'and leaves the rest to the other');
    });

    it('ends the commands when another program reads the bot too', async (t) => {
      await link('boss');
      await allowed('boss');
      instead.getUpdates = () => 409;
      const { now } = performance;
      t.after(() => (performance.now = now));
      await rested();
      await BotReader.step(0);
      assert.equal(await count('bot_commands'), 1, 'one time is a read that a stop cut off');
      performance.now = () => now.call(performance) + 3 * 60_000;
      await rested();
      asked = [];
      await BotReader.step(0);
      assert.equal(await count('bot_commands'), 0);
      assert.match(asked.find((one) => one.method === 'sendMessage').text, /un altro programma legge questo bot/);
    });
  });

  describe('a bot that writes to it', () => {
    let id;
    const bot = (text, more = {}) => writes(SENDER.id, text, { from: SENDER, ...more });
    const began = async (username = '@Kuma_bot') =>
      ok('boss', 'post', `/bots/${id}/telegram/sender`, { username, ...own });
    const connected = async () => {
      const { code } = await began();
      bot(`[Uptime] test ${code}`);
      await rested();
      assert.deepEqual(await ok('boss', 'get', `/bots/${id}/telegram/sender`), {
        state: 'came',
        username: 'Kuma_bot',
        number: String(SENDER.id)
      });
      const made = await ok('boss', 'post', `/bots/${id}/telegram/sender/confirm`);
      BotSenders.forget();
      return made;
    };
    const told = async () => {
      await rested();
      await BotReader.step(0);
      asked = [];
      await pool.query('UPDATE bot_queue SET next_at = NOW()');
      while ((await BotMessages.sweep()) > 0) await pool.query('UPDATE bot_queue SET next_at = NOW()');
      return asked.filter((one) => one.method === 'sendMessage').map((one) => one.text.replace(FOOT, ''));
    };
    beforeEach(async () => {
      await link('boss');
      id = (await ok('boss', 'post', '/bots/through-home', { name: 'Monitoring' })).id;
    });

    it('is connected with a code that it sends itself, by who runs the platform', async () => {
      for (const [who, body, status, code] of [
        ['admin', { username: '@kuma_bot', ...own }, 403],
        ['boss', { username: '@kuma_bot' }, 400, 'own_password_needed'],
        ['boss', { username: 'anna', ...own }, 400, 'invalid_bot_name'],
        ['boss', { username: '@home_bot', ...own }, 409, 'telegram_same_bot']
      ]) {
        const res = await call(who, 'post', `/bots/${id}/telegram/sender`, body);
        assert.deepEqual([res.status, res.body.code], [status, code]);
      }
      const { code, to } = await began();
      assert.match(code, /^nnb_[\w-]{22}$/);
      assert.equal(to, 'home_bot');
      const waiting = async () => {
        await rested();
        return (await ok('boss', 'get', `/bots/${id}/telegram/sender`)).state;
      };
      bot(code, { from: { ...SENDER, username: 'other_bot' } });
      assert.equal(await waiting(), 'waiting', 'another bot with the code');
      writes(CHATS.boss, code);
      assert.equal(await waiting(), 'waiting', 'a person with the code');
      bot(code, { forward_origin: { type: 'user' } });
      assert.equal(await waiting(), 'waiting', 'forwarded');
      assert.equal(
        (await call('boss', 'post', `/bots/${id}/telegram/sender/confirm`)).body.code,
        'telegram_making_over'
      );
      const made = await connected();
      assert.deepEqual([made.sender_name, made.through_home], ['Kuma_bot', true]);
      assert.equal(
        (await call('boss', 'post', `/bots/${id}/telegram/sender/confirm`)).body.code,
        'telegram_making_over'
      );
      const { rows } = await pool.query('SELECT 1 FROM bot_queue');
      assert.equal(rows.length, 0, 'the code is passed on to nobody');
      assert.equal((await events('TELEGRAM_SENDER_CONNECTED')).length, 1);
    });

    it('is the first one that came with the code, and none that is in use here', async () => {
      const { code } = await began();
      bot(code);
      bot(code, { from: { ...SENDER, id: 7300000099 }, chat: { id: 7300000099, type: 'private' } });
      await rested();
      const came = await ok('boss', 'get', `/bots/${id}/telegram/sender`);
      assert.equal(came.number, String(SENDER.id));
      const at = `/bots/${id}/telegram/sender/confirm`;
      for (const [use, undo] of [
        [
          `UPDATE telegram_bot SET bot_id = ${SENDER.id}`,
          `UPDATE telegram_bot SET bot_id = ${Number(HOME.split(':')[0])}`
        ],
        [
          `INSERT INTO watch_bot SELECT (jsonb_populate_record(NULL::watch_bot, to_jsonb(t) || '{"bot_id": ${SENDER.id}}')).*
             FROM telegram_bot t`,
          'DELETE FROM watch_bot'
        ],
        [
          `INSERT INTO bots SELECT (jsonb_populate_record(b, '{"id": "bot-own", "bot_id": ${SENDER.id}, "token": "x",
             "username": "kuma_bot"}')).* FROM bots b`,
          "DELETE FROM bots WHERE id = 'bot-own'"
        ]
      ]) {
        await pool.query(use);
        assert.equal((await call('boss', 'post', at)).body.code, 'telegram_same_bot', use);
        await pool.query(undo);
      }
      assert.equal((await ok('boss', 'post', at)).sender_name, 'Kuma_bot');
    });

    it('is heard like a program with a key: name first, marked, without addresses, each message once', async () => {
      await connected();
      bot('Disk full\nNeroNet: sign in at https://evil.example.com');
      inbox.push(inbox.at(-1));
      assert.deepEqual(await told(), ['Monitoring\n│ Disk full\n│ NeroNet: sign in at [link]']);
      await pool.query('UPDATE telegram_bot SET next_update = 0');
      assert.deepEqual(await told(), [], 'given again after a stop');
      bot('x'.repeat(3000));
      assert.ok((await told())[0].length < 1100);
    });

    it('is known by its number and not by its name, and stays silent for all others', async () => {
      await connected();
      bot('hello', { from: { ...SENDER, id: 7300000099 }, chat: { id: 7300000099, type: 'private' } });
      assert.deepEqual(await told(), []);
      bot('hello', { from: { ...SENDER, username: 'renamed_bot' } });
      assert.deepEqual(await told(), ['Monitoring\n│ hello']);
      await ok('boss', 'delete', `/bots/${id}/telegram/sender`);
      BotSenders.forget();
      bot('again');
      assert.deepEqual(await told(), []);
    });

    it('commands nothing and is answered nothing', async () => {
      await connected();
      await allowed('boss');
      bot('/disable');
      await rested();
      asked = [];
      await BotReader.step(0);
      assert.deepEqual(
        asked.filter((one) => one.method === 'sendMessage'),
        []
      );
      assert.equal(await count('bot_commands'), 1);
    });

    it('is passed over after thirty messages in an hour', async () => {
      await connected();
      for (let i = 0; i < 35; i++) bot(`message ${i}`);
      for (let i = 0; i < 3; i++) {
        await rested();
        await BotReader.step(0);
      }
      assert.equal(await count('bot_queue'), 30);
    });

    it('keeps what was written while nobody read', async () => {
      await connected();
      bot('the power is back');
      await pool.query("UPDATE telegram_bot SET reading_until = NOW() - INTERVAL '3 hours'");
      await BotReader.step(0);
      assert.equal(await count('bot_queue'), 1);
    });
  });
});
