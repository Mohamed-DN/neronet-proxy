const crypto = require('node:crypto');
const http = require('node:http');
const request = require('supertest');
process.env.SOVEREIGN_REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
const { setupTestDatabase } = require('./db');
const { issueConsoleTestToken } = require('./consoleSession');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./longStanding');
const { closeValkey } = require('../../db/valkey');
const { settleAuditWrites } = require('../../utils/audit');
const { CryptoShreddingService } = require('../../services/CryptoShreddingService');
const TotpService = require('../../services/TotpService');
const StandIn = require('../../services/StandIn');
const Calls = require('../../services/StandInCalls');
const Envelope = require('../../services/StandInEnvelope');

const now = () => Math.floor(Date.now() / 1000);

/** One make-believe server. `answer(method, path, body)` gives [status, body], or null to say nothing at all. */
async function serve(answer) {
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const said = await answer(req.method, req.url, JSON.parse(Buffer.concat(parts).toString() || 'null'));
    if (!said) return; // it keeps the line open, like a machine that hangs
    res.writeHead(said[0], { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(said[1]));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

/**
 * A judge and a stand-in as this server sees them. What they say is in `judge.state` and `standIn.state`; what they were asked
 * is kept. Each checks the signature and that the number of a request rises.
 */
async function makeSurvival() {
  const keys = { judge: Envelope.newPair(), standIn: Envelope.newPair() };
  let homeKey = null;
  const check = (type, envelope, seen) => {
    const request = Envelope.open(type, envelope, homeKey);
    if (request.counter !== undefined && request.counter <= seen.counter) return null;
    seen.counter = request.counter ?? seen.counter;
    return request;
  };
  const grant = (number, kind, over = {}) =>
    Envelope.sign(
      'grant',
      {
        number,
        kind,
        server_key: kind === 'home' ? homeKey : keys.standIn.publicKey,
        issued_at: now(),
        not_after: kind === 'home' ? 0 : now() + 3600,
        ...over
      },
      keys.judge.privateKey
    );
  const list = (number, entries, over = {}) =>
    Envelope.sign('list', { number, last: entries.length, entries, complete: true, ...over }, keys.standIn.privateKey);

  const judge = { counter: 0, asked: [], silent: false, hangs: false, knowsOff: true, settings: null, state: {} };
  const standIn = { counter: 0, asked: [], boxes: [], silent: false, hangs: false, refuses: 0, state: {} };
  const reset = () => {
    Object.assign(judge, { asked: [], silent: false, hangs: false, slow: 0, knowsOff: true, challenge: null });
    judge.state = {
      phase: 'home',
      number: 1,
      commands: true,
      unread: null,
      lost: false,
      back_at: null,
      grant: grant(1, 'home')
    };
    Object.assign(standIn, { asked: [], boxes: [], earlier: {}, silent: false, hangs: false, refuses: 0 });
    standIn.state = { standing_in: false, number: 0, list: null, stopped: false, grant: null };
  };

  const judgeServer = await serve(async (method, path, body) => {
    if (judge.hangs) return null;
    if (judge.slow) await new Promise((resolve) => setTimeout(resolve, judge.slow));
    let request;
    try {
      request = check('judge-request', body, judge);
    } catch {
      return [401, {}];
    }
    if (!request) return [409, { error: 'counter', counter: judge.counter }];
    if (request.event === 'setup' && judge.challenge && request.challenge !== judge.challenge) {
      return [409, { error: 'challenge', challenge: judge.challenge }];
    }
    judge.asked.push(request);
    if (request.event === 'off' && !judge.knowsOff) return [400, {}];
    if (request.event === 'setup') {
      if (!judge.state.lost && judge.state.phase !== 'home') return [409, {}];
      judge.settings = request.settings;
      judge.state.lost = false;
      judge.state.phase = 'home';
    }
    judge.onAsk?.(request);
    return [200, judge.state];
  });
  const standInServer = await serve((method, path, body) => {
    if (standIn.hangs) return null;
    try {
      if (method === 'PUT' && path === '/v1/box') {
        const box = Envelope.open('box', body, homeKey);
        if (standIn.refuses) return [standIn.refuses, {}];
        if (standIn.boxes.length > 0 && box.number <= standIn.boxes.at(-1).number) {
          return [409, { error: 'number', number: standIn.boxes.at(-1).number }];
        }
        standIn.boxes.push(box);
        return [200, {}];
      }
      const request = check('standin-request', body, standIn);
      if (!request) return [409, { error: 'counter', counter: standIn.counter }];
      standIn.asked.push(request);
      return [200, standIn.earlier?.[request.number] ?? standIn.state];
    } catch {
      return [401, {}];
    }
  });

  const at = { 'https://judge.test': judgeServer, 'https://standin.test': standInServer };
  const out = [];
  const fetch = (url, options) => {
    out.push(url);
    const { origin, pathname } = new URL(url);
    const silent = origin === 'https://judge.test' ? judge.silent : standIn.silent;
    if (!at[origin] || silent) return Promise.reject(new TypeError('fetch failed'));
    return globalThis.fetch(`http://127.0.0.1:${at[origin].address().port}${pathname}`, options);
  };

  /** A part of the newest box, opened as the stand-in would with the half that the judge gives it. */
  const openBox = (part, box = standIn.boxes.at(-1)) =>
    Envelope.openPart(part, box.number, box[part], {
      judge: { [part]: judge.settings[`share_${part}`] },
      stand_in: { [part]: box[`share_${part}`] }
    });

  return {
    keys,
    judge,
    standIn,
    grant,
    list,
    reset,
    fetch,
    out,
    openBox,
    now,
    homeKey: () => homeKey,
    knowHome(key) {
      homeKey = key;
      reset();
    },
    close() {
      for (const server of [judgeServer, standInServer]) {
        server.closeAllConnections();
        server.close();
      }
    }
  };
}

const ORG = 'org-surv';
const TOKEN = '123456789:not-a-token-of-any-bot-there-is-0000';
const CHAT = 4711;
const RECOVERY = 90;

/**
 * A platform with people, devices, a judge and a stand-in: boss and second run the platform, keeper the organisation, member and
 * other are in it. `on()` switches survival mode on as boss would, and waits for the first box.
 */
async function makePlatform() {
  const db = await setupTestDatabase();
  const { pool } = db;
  const app = require('../../server').createApp();
  const survival = await makeSurvival();
  const as = {};
  const people = [];
  let used = 0;

  await pool.query("INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'Surv', 'surv', 'deny')", [
    ORG
  ]);
  async function person(name, platform = 'user', role = 'member') {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id, totp_enabled, totp_secret, totp_recovery_codes)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4, TRUE, $5, $6::jsonb)`,
      [
        name,
        OWN_PASSWORD_HASH,
        platform,
        ORG,
        TotpService.generateSecret(20),
        JSON.stringify(Array.from({ length: RECOVERY }, (_, i) => TotpService.hashRecoveryCode(`${name}-${i}`)))
      ]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, $2, $3)",
      [name, ORG, role]
    );
    people.push({ id: name, sub: name, username: name, role: platform, organization_id: ORG, org_role: role });
  }
  /** Everybody signs in, again after something ended the sessions. */
  async function signIn() {
    const { rows } = await pool.query("SELECT id FROM users WHERE status = 'active'");
    const active = new Set(rows.map((r) => r.id));
    for (const claims of people.filter((one) => active.has(one.id))) {
      as[claims.id] = await issueConsoleTestToken(claims, { expiresIn: '55m' });
    }
  }
  await person('boss', 'super-admin', 'owner');
  await person('second', 'super-admin', 'admin');
  await person('keeper', 'user', 'admin');
  await person('member');
  await person('other');
  await makeAccountsLongStanding(pool);
  await signIn();
  await pool.query("INSERT INTO watch_bot (bot_id, username, token) VALUES (123456789, 'oracle_bot', $1)", [
    CryptoShreddingService.wrapDEK(Buffer.from(TOKEN), 'server:telegram-watch')
  ]);
  await pool.query(
    "INSERT INTO watch_chats (user_id, organization_id, bot_id, chat, language) VALUES ('boss', $1, 123456789, $2, 'it')",
    [ORG, await CryptoShreddingService.sealForOrg(ORG, String(CHAT))]
  );

  let host = 10;
  /** A device: { id, key }. */
  async function device(id, owner, { capable = true, more = {} } = {}) {
    const key = crypto.randomBytes(32).toString('hex');
    host += 1;
    const row = {
      id,
      name: id,
      public_key: key,
      user_id: owner,
      organization_id: ORG,
      is_healthy: true,
      transports_built: ['udp', 'derp'],
      overlay_ipv4: `100.64.70.${host}`,
      overlay_ipv6: `fd00:70::${host}`,
      node_capabilities: ['derp-v2', ...(capable ? ['stand-in-v1'] : [])],
      ...more
    };
    const names = Object.keys(row);
    await pool.query(
      `INSERT INTO nodes (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row)
    );
    return { id, key, overlay: row.overlay_ipv4 };
  }

  /** `from` may reach `to` on one TCP port. */
  const rule = (id, from, to, port) =>
    pool.query(
      `INSERT INTO acl_rules (id, description, organization_id, protocol, source_cidr, destination_cidr, port_start, port_end)
       VALUES ($1::text, 'about-' || $1::text, $2, 'TCP', $3::text || '/32', $4::text || '/32', $5, $5)`,
      [id, ORG, from.overlay, to.overlay, port]
    );

  const call = (who, method, path = '', body) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const own = (who = 'boss') => ({
    current_password: OWN_PASSWORD,
    recovery_code: `${who}-${used++}`
  });
  const settings = () => ({
    stand_in_url: 'https://standin.test/',
    stand_in_key: survival.keys.standIn.publicKey,
    judge_url: 'https://judge.test',
    judge_key: survival.keys.judge.publicKey
  });
  const row = async () => (await pool.query('SELECT * FROM stand_in')).rows[0];

  async function prepare() {
    const res = await call('boss', 'post', '/stand-in/prepare');
    if (res.status !== 200) throw new Error(res.text);
    if (survival.homeKey() !== res.body.home.key) survival.knowHome(res.body.home.key);
    return res.body;
  }
  /** As after an installation, with survival mode on. */
  async function on() {
    for (const table of ['stand_in_held', 'stand_in_entries', 'stand_in_codes', 'stand_in']) {
      await pool.query(`DELETE FROM ${table}`);
    }
    StandIn.stopSweeper();
    Calls.setFetch(survival.fetch);
    await prepare();
    survival.reset();
    const res = await call('boss', 'put', '/stand-in', { ...settings(), ...own() });
    if (res.status !== 200) throw new Error(res.text);
    survival.out.length = 0;
    return res.body;
  }

  Calls.setFetch(survival.fetch);
  return {
    ORG,
    TOKEN,
    CHAT,
    db,
    pool,
    app,
    as,
    survival,
    person,
    signIn,
    device,
    rule,
    call,
    own,
    settings,
    row,
    prepare,
    on,
    one: async (sql, values) => (await pool.query(sql, values)).rows[0],
    events: async (type) => {
      await settleAuditWrites();
      return (await pool.query('SELECT * FROM audit_events WHERE event_type = $1 ORDER BY id', [type])).rows;
    },
    async close() {
      StandIn.stopSweeper();
      Calls.setFetch(null);
      survival.close();
      await settleAuditWrites();
      await closeValkey();
      await db.cleanup();
    }
  };
}

module.exports = { makeSurvival, makePlatform };
