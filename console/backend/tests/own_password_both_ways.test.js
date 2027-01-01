const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const request = require('supertest');

// Before the routes are loaded: every guard they make is known here, and says for which route it let somebody through.
const guards = new Map();
const passed = new Set();
const OwnPassword = require('../middleware/ownPassword');
const { requireOwnPassword } = OwnPassword;
OwnPassword.requireOwnPassword = (options) => {
  const guard = requireOwnPassword(options);
  const watched = (req, res, next) =>
    guard(req, res, (err) => {
      if (!err) passed.add(`${req.method} ${options.what} @ ${routeName(req.route)}`);
      return next(err);
    });
  guards.set(watched, options);
  return watched;
};

const { setupTestDatabase } = require('./helpers/db');
const { makeAccountsLongStanding } = require('./helpers/longStanding');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const DuressService = require('../services/DuressService');
const TelegramBot = require('../services/TelegramBot');
const NukeEngine = require('../modules/nuke/NukeEngine');

const BACKEND = path.join(__dirname, '..');
const OWN = 'everyday-Word-1';
const DURESS = 'second-Word-1';
const OPENING = 'third-Word-1';
const ENDING = 'fourth-Word-1';
const FAR = new Date(Date.now() + 86_400_000 * 30).toISOString();
const BOT = `123456:${'A'.repeat(35)}`;

const routeNames = new Map();
function routeName(route) {
  if (!routeNames.has(route)) routeNames.set(route, `${route.path}#${routeNames.size}`);
  return routeNames.get(route);
}

/** Every route of every router that is loaded, with the guards it asks: named in its handlers, or called by one of them. */
function guardedRoutes() {
  const found = [];
  for (const [file, { exports: router }] of Object.entries(require.cache)) {
    if (!file.startsWith(BACKEND) || file.includes('node_modules') || !Array.isArray(router?.stack)) continue;
    const source = fs.readFileSync(file, 'utf8');
    const names = [...source.matchAll(/const (\w+) =[^;]*?requireOwnPassword\(/g)].map((m) => m[1]);
    for (const { route } of router.stack) {
      if (!route) continue;
      for (const { method, handle } of route.stack) {
        const verb = method.toUpperCase();
        const where = `${path.relative(BACKEND, file)} ${verb} ${route.path}`;
        const is = (what) => `${verb} ${what} @ ${routeName(route)}`;
        if (guards.has(handle)) found.push({ where, is: [is(guards.get(handle).what)] });
        else if (names.some((name) => String(handle).includes(`${name}(req, res,`)))
          found.push({ where, is: [...guards.values()].map(({ what }) => is(what)) });
      }
    }
  }
  return found;
}

/** What an answer is made of, without what differs between any two people. */
function shape(value) {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, key === 'error' || key === 'code' ? value[key] : shape(value[key])])
    );
  }
  return value === null ? 'null' : typeof value;
}

describe('A route that asks again for the own password answers both ordinary sessions alike', () => {
  let db;
  let app;
  const wipes = [];
  const query = (sql, params) => db.pool.query(sql, params);
  const send = (token, method, url, body) =>
    request(app)[method](url).set('Authorization', `Bearer ${token}`).send(body);

  let n = 0;
  /** An organisation with its owner, who has all four passwords, a member and a device of theirs. */
  async function home({ modules = true } = {}) {
    n += 1;
    const org = `bw-org-${n}`;
    const id = `bw-${n}`;
    const hash = (word) => bcrypt.hash(word, 4);
    await query('INSERT INTO organizations (id, name, slug, profile) VALUES ($1::text, $1::text, $1::text, $2)', [
      org,
      modules ? 'standard' : 'regulated'
    ]);
    await query(
      `INSERT INTO users (id, username, email, password_hash, password_hash_root, password_hash_stealth_wipe,
                          password_hash_nuclear_wipe, role, organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4, $5, 'super-admin', $6)`,
      [id, await hash(OWN), await hash(OPENING), await hash(DURESS), await hash(ENDING), org]
    );
    for (const other of [`${id}-member`, `${id}-chief`]) {
      await query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::text, $1::text, $1::text || '@example.test', 'x', $2, $3)`,
        [other, other.endsWith('chief') ? 'super-admin' : 'user', org]
      );
    }
    for (const [who, role] of [
      [id, 'owner'],
      [`${id}-member`, 'member']
    ]) {
      await query(
        "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, $2, $3)",
        [who, org, role]
      );
    }
    return { org, id };
  }

  async function hide({ org, id }) {
    await query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ('cmp-' || $1::text, $2, $1::text, $1::text, '100.64.9.0/24', TRUE) ON CONFLICT (id) DO NOTHING`,
      [id, org]
    );
  }
  const hidden = async ({ org }) =>
    (await query('SELECT 1 FROM compartments WHERE organization_id = $1 AND is_hidden', [org])).rowCount;

  async function signIn({ id }, password) {
    const res = await request(app).post('/api/auth/login').send({ username: id, password });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.compartment_access, 'standard');
    return res.body.token;
  }

  const phrase = { confirmation_text: 'DELETE MY ACCOUNT', disclaimer_accepted: true };
  const timer = { heartbeat_interval_seconds: 3600 };
  const destination = { name: 'c', protocol: 'udp', endpoint: '127.0.0.1:9' };
  const platform = { passphrase: 'a-long-passphrase', heartbeat_interval_seconds: 30 * 86_400 };
  const armed = ({ id }) =>
    query(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
       VALUES ('dms-owner-master', $1, 'owner_global', 'x', 86400, NOW() + INTERVAL '9 days')`,
      [id]
    );
  const alone = ({ id }) => query('DELETE FROM users WHERE id = $1', [`${id}-member`]);
  const door = '/api/services/door';
  const shared = '/api/shared-sign-in';

  // [method, address, body, more]. What a route answers after the password counts too: some of them have nothing to do here.
  const ROUTES = [
    ['post', '/api/auth/mfa/setup', {}, { status: 200 }],
    ['post', '/api/auth/setup-passwords', { pwd_root: 'another-Word-1' }, { status: 200 }],
    ['post', '/api/auth/setup-passwords', { remove: ['pwd_stealth'] }, { status: 200 }],
    [
      'post',
      '/api/users',
      (w) => ({ username: `${w.id}-x`, password: 'chosen-Word-1', role: 'super-admin' }),
      { status: 201 }
    ],
    ['put', (w) => `/api/users/${w.id}`, { password: 'chosen-Word-1' }, { status: 200 }],
    ['put', (w) => `/api/users/${w.id}`, (w) => ({ email: `${w.id}-new@example.test` }), { status: 200 }],
    ['delete', (w) => `/api/users/${w.id}-chief`, {}, { status: 200 }],
    ['delete', (w) => `/api/organizations/${w.org}`, {}, { status: 200 }],
    ['post', (w) => `/api/organizations/${w.org}/members/${w.id}-member/reset-authenticator`, { code: '123456' }],
    ['post', '/api/connect-keys', { name: 'Home', can: ['devices'] }, { status: 201 }],
    [
      'post',
      '/api/manage-keys',
      { name: 'Program', can: { devices: 'read' }, code: 'ABCDEFGH', fingerprint: '0'.repeat(64) },
      { status: 404 }
    ],
    ['put', '/api/server-watch', { node_id: 'no-such' }],
    ['delete', '/api/server-watch', {}],
    ['put', '/api/server-watch/telegram', { token: BOT }],
    ['delete', '/api/server-watch/telegram', {}],
    ['post', '/api/server-watch/telegram/make', { name: 'Second bot' }],
    ['post', '/api/bots', { name: 'Monitoring', token: BOT }],
    ['post', '/api/bots/make', { name: 'Monitoring' }],
    ['put', '/api/bots/commands', { may: ['status'], wake: [], days: 30 }],
    ['post', '/api/bots/no-such/telegram/sender', { username: '@monitoring_bot' }],
    ['put', '/api/bots/no-such/telegram', { token: BOT }],
    ['delete', '/api/bots/no-such/telegram', {}],
    ['put', '/api/alerts/telegram', { token: BOT }],
    ['delete', '/api/alerts/telegram', {}],
    ['put', '/api/stand-in', {}],
    ['delete', '/api/stand-in', {}],
    ['post', '/api/stand-in/codes', {}],
    ['post', '/api/stand-in/drill', {}],
    ['put', door, { node_id: 'no-such' }],
    ['post', `${door}/certificate`, {}],
    ['post', `${door}/certificate/check`, { accept_others: [] }],
    ['post', `${door}/certificate/lists`, {}, { status: 200 }],
    ['put', '/api/services/no-such/page-keys', { keys: [] }],
    [
      'post',
      '/api/links',
      { service_id: 'no-such', secret_sha256: 'ab'.repeat(32), minutes: 60 },
      { field: 'password' }
    ],
    ['put', '/api/links/entrance', { node_id: null }, { field: 'password' }],
    ['post', '/api/spaces/no-such/password', {}],
    ['post', '/api/spaces/providers', { name: 'Files', host: 'files.example.test', max_gib: 10 }, { status: 201 }],
    ['patch', '/api/spaces/providers/no-such', { host: 'files.example.test' }],
    ['post', '/api/spaces/providers/no-such/token', {}],
    ['post', '/api/passkeys/start', {}],
    ['post', `${shared}/account/connect`, {}],
    ['post', `${shared}/account/disconnect`, {}],
    ['put', `${shared}/connection`, {}],
    ['patch', `${shared}/connection`, {}],
    ['post', `${shared}/connection/keys`, { keys: [] }],
    ['delete', `${shared}/connection`, {}],
    ['put', `${shared}/groups/no-such`, {}],
    ['post', `${shared}/people/no-such/disconnect`, {}],
    ['post', '/api/nuke/user/schedule', { scheduled_deletion_at: FAR }, { status: 200 }],
    ['post', '/api/nuke/user/cancel-scheduled', {}, { status: 200 }],
    ['post', '/api/nuke/personal-dms/setup', timer, { status: 200 }],
    ['post', '/api/nuke/personal-dms/off', {}, { status: 200 }],
    ['post', '/api/audit/siem', destination, { field: 'password', status: 201 }],
    ['put', '/api/audit/siem/no-such', {}, { field: 'password' }],
    ['delete', '/api/audit/siem/no-such', {}, { field: 'password' }],
    ['post', '/api/nuke/user/self-destruct', phrase, { status: 200, prepare: alone }],
    ['post', '/api/nuke/owner-dms/setup', platform, { field: 'password', status: 200 }],
    ['post', '/api/nuke/owner-dms/off', {}, { field: 'password', status: 200, prepare: armed }],
    [
      'post',
      '/api/nuke/owner-dms/trigger',
      { confirmation_phrase: 'DESTROY EVERYTHING PERMANENTLY' },
      { field: 'password', status: 200 }
    ],
    [
      'post',
      '/api/nuke/dual-auth/request',
      (w) => ({ target_type: 'organization', target_id: w.org }),
      { status: 201 }
    ],
    ['post', '/api/nuke/dual-auth/approve/no-such', {}]
  ];

  before(async () => {
    db = await setupTestDatabase();
    await makeAccountsLongStanding(db.pool);
    app = createApp();
    TelegramBot.setFetch(async () => new Response('{"ok":false,"error_code":401}', { status: 401 }));
    // The erasing itself has its own tests, and would leave nothing here to compare with.
    NukeEngine.executeOwnerGlobalCascadingWipe = async () => ({ success: true });
    const { wipeHiddenCompartments } = DuressService;
    DuressService.wipeHiddenCompartments = (user, options) => {
      wipes.push([user.id, options.via]);
      return wipeHiddenCompartments(user, options);
    };
  });
  after(async () => {
    TelegramBot.setFetch(globalThis.fetch);
    if (db) await db.cleanup();
    closeValkey();
  });

  for (const [method, address, body, { field = 'current_password', status, prepare } = {}] of ROUTES) {
    const of = (value, who) => (typeof value === 'function' ? value(who) : value);
    const name = `${method.toUpperCase()} ${of(address, { id: ':id', org: ':org' })}`;
    it(`${name} ${typeof body === 'function' ? '' : Object.keys(body).join(' ')}`.trim(), async () => {
      const answers = [];
      for (const password of [OWN, DURESS]) {
        const who = await home();
        await query('DELETE FROM dead_man_switch');
        if (prepare) await prepare(who);
        const token = await signIn(who, password);
        await hide(who);
        const ask = (word) => send(token, method, of(address, who), { ...of(body, who), [field]: word });

        const wrong = await ask('not-a-Word-1');
        assert.equal(wrong.body.code, 'own_password_wrong', `${name}: ${JSON.stringify(wrong.body)}`);
        assert.equal(await hidden(who), 1);

        const seen = wipes.length;
        const res = await ask(password);
        if (status) assert.equal(res.status, status, JSON.stringify(res.body));
        assert.ok(res.status < 500 || res.body.code, JSON.stringify(res.body));
        assert.deepEqual(wipes.slice(seen), password === DURESS ? [[who.id, 'confirm']] : []);
        if (password === DURESS) assert.equal(await hidden(who), 0, 'the hidden groups are gone');
        const text = JSON.stringify([shape(wrong.body), shape(res.body)]).replaceAll(who.id, 'ID');
        answers.push({ wrong: wrong.status, status: res.status, bodies: JSON.parse(text) });
      }
      assert.deepEqual(answers[1], answers[0]);
    });
  }

  it('leaves the passkeys as they are, whichever password confirmed a change of them', async () => {
    const changes = [
      ['post', () => '/api/auth/setup-passwords', { pwd_standard: 'chosen-Word-1' }],
      ['post', () => '/api/auth/setup-passwords', { pwd_stealth: 'chosen-Word-1' }],
      ['post', () => '/api/auth/setup-passwords', { remove: ['pwd_stealth'] }],
      ['put', (w) => `/api/users/${w.id}`, { password: 'chosen-Word-1' }]
    ];
    for (const [method, address, body] of changes) {
      const answers = [];
      for (const password of [OWN, DURESS]) {
        const who = await home();
        await query(
          `INSERT INTO passkeys (id, user_id, credential_id, handle, public_key, host, name)
           VALUES (gen_random_uuid(), $1, 'key-' || $1::text, 'h', 'k', 'localhost', 'Phone')`,
          [who.id]
        );
        const token = await signIn(who, password);
        const list = () => request(app).get('/api/passkeys?host=localhost').set('Authorization', `Bearer ${token}`);
        const seen = (await list()).body;
        const res = await send(token, method, address(who), { ...body, current_password: password });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.deepEqual((await list()).body, seen);
        assert.deepEqual(
          seen.passkeys.map(({ name }) => name),
          ['Phone']
        );
        answers.push({ change: shape(res.body), list: shape(seen) });
      }
      assert.deepEqual(answers[1], answers[0], `${method} ${JSON.stringify(body)}`);
    }
  });

  it('knows every route that asks for it', () => {
    const routes = guardedRoutes();
    assert.ok(routes.length >= 30, `${routes.length} found`);
    const missing = routes.filter(({ is }) => !is.some((one) => passed.has(one))).map(({ where }) => where);
    assert.deepEqual(missing, [], 'a route that asks for the own password belongs in ROUTES');
    const unused = [...guards.values()].map(({ what }) => what).filter((what) => ![...passed].join().includes(what));
    assert.deepEqual(unused, []);
  });

  it('takes neither the opening password nor the one that ends the account', async () => {
    const who = await home();
    const token = await signIn(who, OWN);
    await hide(who);
    for (const word of [OPENING, ENDING]) {
      const res = await send(token, 'post', '/api/auth/mfa/setup', { current_password: word });
      assert.deepEqual([res.status, res.body.code], [400, 'own_password_wrong']);
    }
    assert.equal(await hidden(who), 1);
  });

  it('takes only the ordinary one where the organisation has no duress passwords', async () => {
    const who = await home({ modules: false });
    const token = await signIn(who, OWN);
    await hide(who);
    const res = await send(token, 'post', '/api/auth/mfa/setup', { current_password: DURESS });
    assert.deepEqual([res.status, res.body.code], [400, 'own_password_wrong']);
    assert.equal(await hidden(who), 1);
    assert.equal((await send(token, 'post', '/api/auth/mfa/setup', { current_password: OWN })).status, 200);
  });

  it('compares as often whatever is stored and whichever was typed', async () => {
    const both = await home();
    const plain = await home();
    await query('UPDATE users SET password_hash_stealth_wipe = NULL WHERE id = $1', [plain.id]);
    const real = bcrypt.compare;
    const counts = [];
    for (const [who, word] of [
      [both, OWN],
      [both, DURESS],
      [both, 'not-a-Word-1'],
      [plain, OWN],
      [plain, 'not-a-Word-1']
    ]) {
      const token = await signIn(who, OWN);
      let count = 0;
      bcrypt.compare = (...args) => {
        count += 1;
        return real(...args);
      };
      try {
        await send(token, 'post', '/api/auth/mfa/setup', { current_password: word });
      } finally {
        bcrypt.compare = real;
      }
      counts.push(count);
    }
    assert.deepEqual(counts, [2, 2, 2, 2, 2]);
  });

  it('goes on when the hidden groups could not be removed', async () => {
    const who = await home();
    const token = await signIn(who, DURESS);
    const real = DuressService.wipeHiddenCompartments;
    DuressService.wipeHiddenCompartments = async () => {
      throw new Error('no answer');
    };
    try {
      assert.equal((await send(token, 'post', '/api/auth/mfa/setup', { current_password: DURESS })).status, 200);
    } finally {
      DuressService.wipeHiddenCompartments = real;
    }
  });
});
