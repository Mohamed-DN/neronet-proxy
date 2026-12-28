// Survival mode and the bots (ADR 0097, 0102, 0103): each bot has one reader, and what is written to the one of this server waits
// while somebody else commands. Telegram, the judge and the stand-in are make-believe.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { makePlatform } = require('./helpers/survival');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const NetmapService = require('../services/NetmapService');
const StandIn = require('../services/StandIn');
const BotReader = require('../services/BotReader');
const TelegramBot = require('../services/TelegramBot');

const HOME = '987654321:the-token-of-the-bot-of-this-server-000';

describe('survival mode and the bots', () => {
  let p;
  const s = () => p.survival;
  let asked = [];
  let hooked = false;
  const reads = (token) => asked.filter((one) => one.method === 'getUpdates' && one.token === token).length;
  const answer = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const rested = () => p.pool.query('UPDATE telegram_bot SET reading_until = NULL');

  /** As the judge and the stand-in say it: somebody else commands, and shows this list, or none that can be read. */
  const away = (entries) => {
    const grant = s().grant(2, 'people');
    Object.assign(s().judge.state, { phase: 'survival', commands: false, number: 2, grant });
    Object.assign(s().standIn.state, { standing_in: true, number: 2, grant, list: entries && s().list(2, entries) });
  };
  async function commandsOf(who) {
    await p.pool.query(
      `INSERT INTO alert_browsers (id, user_id, organization_id, way, endpoint_hash, subscription, label, language)
       VALUES ('chat-' || $1::text, $1::text, $2, 'telegram', $3, 'x', 'x', 'it')`,
      [who, p.ORG, crypto.createHash('sha256').update(who).digest('hex')]
    );
    await p.pool.query(
      `INSERT INTO bot_commands (user_id, organization_id, chat, may, expires_at)
       VALUES ($1::text, $2, 'chat-' || $1::text, '{status}', NOW() + INTERVAL '1 day')`,
      [who, p.ORG]
    );
  }

  before(async () => {
    p = await makePlatform();
    await p.pool.query("INSERT INTO telegram_bot (bot_id, username, token) VALUES (987654321, 'casa_bot', $1)", [
      CryptoShreddingService.wrapDEK(Buffer.from(HOME), 'server:telegram')
    ]);
    TelegramBot.setFetch(async (url) => {
      const [, token, method] = /\/bot([^/]+)\/(\w+)$/.exec(url);
      asked.push({ token, method });
      if (method === 'getUpdates' && hooked && token === p.TOKEN) return answer({ ok: false, error_code: 409 }, 409);
      return answer({ ok: true, result: method === 'getUpdates' ? [] : true });
    });
    await p.on();
    await commandsOf('second');
    await commandsOf('keeper');
  });
  after(async () => {
    TelegramBot.setFetch(null);
    await p.close();
  });

  it('give neither the judge nor the stand-in anything of the bot of this server', async () => {
    assert.strictEqual(await require('../services/StandInCalls').sendBox(), true);
    const out = JSON.stringify([s().judge.asked, s().judge.settings, s().openBox('network'), s().openBox('people')]);
    assert.ok(out.includes(p.TOKEN), 'the judge has the one of the outside watch');
    for (const word of [HOME, 'casa_bot', '987654321', 'chat-second', 'passkey', 'bot_commands']) {
      assert.ok(!out.includes(word), word);
    }
  });

  it('say that the judge reads the bot of the outside watch, as long as it does', async () => {
    const link = () => p.call('second', 'get', '/server-watch/telegram/link');
    const begun = await p.call('second', 'post', '/server-watch/telegram/link', { language: 'it', time_zone: 'UTC' });
    assert.ok(begun.status < 300, begun.text);
    hooked = true;
    assert.deepStrictEqual((await link()).body, { state: 'waiting', trouble: 'telegram_stand_in_reads' });
    await p.pool.query('UPDATE stand_in SET on_since = NULL');
    await p.pool.query('UPDATE watch_bot SET reading_until = NULL');
    assert.deepStrictEqual((await link()).body, { state: 'waiting', trouble: 'telegram_bot_in_use' });
    await p.pool.query('UPDATE stand_in SET on_since = NOW()');
    hooked = false;
  });

  it('leave at Telegram what is written to this server until it knows who was blocked', async () => {
    await rested();
    asked = [];
    await BotReader.step(0);
    assert.strictEqual(reads(HOME), 1, 'while it commands');

    away(null);
    await StandIn.tick();
    await rested();
    asked = [];
    await BotReader.step(0);
    assert.strictEqual(reads(HOME), 0, 'while its list is not read');
    for (const [method, path] of [
      ['post', '/passkeys'],
      ['put', '/bots/commands'],
      ['post', '/bots/one/telegram/sender/confirm']
    ]) {
      assert.strictEqual((await p.call('boss', method, path, {})).body.code, 'stand_in_waits', path);
    }

    away([{ n: 1, kind: 'person', id: 'keeper', devices: [], at: s().now() }]);
    await StandIn.tick();
    const { rows } = await p.pool.query('SELECT user_id FROM bot_commands');
    assert.deepStrictEqual(rows, [{ user_id: 'second' }], 'whoever was blocked there commands nothing any more');
    await BotReader.step(0);
    assert.strictEqual(reads(HOME), 1, 'then it is read again');
  });

  it('tell the key of a hidden device that was closed only to those who could have had it', async () => {
    await p.pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-hid', $1, 'hid', 'hid', TRUE)",
      [p.ORG]
    );
    const inside = { more: { compartment_id: 'cmp-hid' } };
    const [gone, beside] = [await p.device('hid-1', 'member', inside), await p.device('hid-2', 'member', inside)];
    const outside = await p.device('shown', 'member');
    const first = { n: 1, kind: 'person', id: 'keeper', devices: [], at: s().now() };
    away([first, { n: 2, kind: 'person', id: 'other', devices: [gone.key], at: s().now() }]);
    await StandIn.tick();
    const told = async ({ id }) => (await NetmapService.buildNetmap(id)).revoked_keys.includes(gone.key);
    assert.deepStrictEqual([await told(beside), await told(outside)], [true, false]);
  });
});
