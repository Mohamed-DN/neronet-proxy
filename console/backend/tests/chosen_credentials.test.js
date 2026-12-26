const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const TotpService = require('../services/TotpService');
const { runMigrations, MIGRATION_LOCK_ID } = require('../db/migrator');
const { formatSyslogRFC5424 } = require('../services/SiemExporter');
const { passwordProblem } = require('../utils/passwordRule');

const PASSWORD = 'a-long-enough-one';

describe('Passwords, codes and keys', () => {
  let db;
  let app;

  async function person(id, columns = {}) {
    const values = { password_hash: await bcrypt.hash(PASSWORD, 4), ...columns };
    const names = Object.keys(values);
    await db.pool.query(
      `INSERT INTO users (id, username, email, role, status, organization_id, ${names.join(', ')})
       VALUES ($1::text, $1::text, $1::text || '@example.test', 'user', 'active', 'org-default',
               ${names.map((_, i) => `$${i + 2}`).join(', ')})`,
      [id, ...Object.values(values)]
    );
  }
  const login = (username, password, more = {}) =>
    request(app)
      .post('/api/auth/login')
      .send({ username, password, ...more });

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
  });

  after(async () => {
    if (db) await db.cleanup();
  });

  it('refuses a password that is too short, or longer than what is compared', async () => {
    assert.strictEqual(passwordProblem('12345678'), null);
    assert.match(passwordProblem('1234567'), /at least 8/);
    assert.match(passwordProblem('x'.repeat(73)), /at most 72/);
    assert.match(passwordProblem('è'.repeat(37)), /at most 72/);

    await person('cc-change');
    const token = await issueConsoleTestToken(
      { id: 'cc-change', username: 'cc-change', role: 'user', organization_id: 'org-default' },
      { expiresIn: '15m' }
    );
    const as = (call) => call.set('Authorization', `Bearer ${token}`);
    const short = await as(request(app).put('/api/users/cc-change')).send({
      password: 'short',
      current_password: PASSWORD
    });
    assert.strictEqual(short.status, 400);
    const hidden = await as(request(app).post('/api/auth/setup-passwords')).send({
      pwd_root: 'short',
      current_password: PASSWORD
    });
    assert.strictEqual(hidden.status, 400);
    assert.strictEqual((await login('cc-change', PASSWORD)).status, 200, 'the old one still works');
  });

  it('asks an administrator for their own password before it makes another one, or sets the password of somebody', async () => {
    await person('cc-chief');
    await db.pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'cc-chief'");
    await person('cc-subject');
    const token = await issueConsoleTestToken({ id: 'cc-chief', username: 'cc-chief', role: 'super-admin' });
    const send = (method, path, body) => request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
    const second = { username: 'cc-second', password: 'chosen-by-a-thief', role: 'super-admin' };
    const change = { password: 'chosen-by-a-thief' };
    for (const current_password of [undefined, { a: 1 }, 'a guess']) {
      assert.strictEqual((await send('post', '/api/users', { ...second, current_password })).status, 400);
      assert.strictEqual((await send('put', '/api/users/cc-subject', { ...change, current_password })).status, 400);
    }
    assert.strictEqual((await login('cc-second', second.password)).status, 401);
    assert.strictEqual((await login('cc-subject', PASSWORD)).status, 200);
    const { rows } = await db.pool.query(
      `SELECT event_type FROM audit_events WHERE actor_user_id = 'cc-chief' AND event_type LIKE '%REJECTED' ORDER BY 1`
    );
    assert.deepStrictEqual(rows, [
      { event_type: 'USER_CREATE_REJECTED' },
      { event_type: 'USER_PASSWORD_CHANGE_REJECTED' }
    ]);

    // With it both work, and an ordinary account needs none.
    const current_password = PASSWORD;
    assert.strictEqual((await send('post', '/api/users', { ...second, current_password })).status, 201);
    assert.strictEqual((await send('put', '/api/users/cc-subject', { ...change, current_password })).status, 200);
    assert.strictEqual((await login('cc-subject', change.password)).status, 200);
    assert.strictEqual(
      (await send('post', '/api/users', { username: 'cc-plain-2', password: 'long-enough' })).status,
      201
    );
  });

  it('tells somebody whose password another person chose, until they choose their own', async () => {
    await person('cc-boss');
    await db.pool.query("UPDATE users SET role = 'super-admin' WHERE id = 'cc-boss'");
    await person('cc-told');
    const boss = await issueConsoleTestToken({ id: 'cc-boss', username: 'cc-boss', role: 'super-admin' });
    const change = (token, password, current) =>
      request(app)
        .put('/api/users/cc-told')
        .set('Authorization', `Bearer ${token}`)
        .send({ password, current_password: current });
    const signIn = async (password) => {
      const { body } = await login('cc-told', password);
      const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${body.token}`);
      assert.strictEqual(me.status, 200, JSON.stringify(body));
      assert.strictEqual(body.user.password_set_by_other_at, me.body.user.password_set_by_other_at);
      return { token: body.token, since: me.body.user.password_set_by_other_at };
    };
    assert.strictEqual((await signIn(PASSWORD)).since, null);
    assert.strictEqual((await change(boss, 'chosen-by-the-boss', PASSWORD)).status, 200);
    const told = await signIn('chosen-by-the-boss');
    assert.ok(Date.now() - new Date(told.since) < 60_000);
    const same = await change(told.token, 'chosen-by-the-boss', 'chosen-by-the-boss');
    assert.deepStrictEqual([same.status, same.body.code], [400, 'password_unchanged']);
    const tiers = (password) =>
      request(app)
        .post('/api/auth/setup-passwords')
        .set('Authorization', `Bearer ${told.token}`)
        .send({ pwd_standard: password, current_password: 'chosen-by-the-boss' });
    assert.strictEqual((await tiers('chosen-by-the-boss')).status, 200);
    assert.ok((await signIn('chosen-by-the-boss')).since, 'the same password is not their own choice');
    assert.strictEqual((await tiers('only-mine-now')).status, 200);
    assert.strictEqual((await signIn('only-mine-now')).since, null);

    assert.strictEqual((await change(boss, 'chosen-once-more', PASSWORD)).status, 200);
    const again = await signIn('chosen-once-more');
    assert.strictEqual((await change(again.token, 'mine-once-more', 'chosen-once-more')).status, 200);
    assert.strictEqual((await signIn('mine-once-more')).since, null);

    const made = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${boss}`)
      .send({ username: 'cc-made', password: 'made-for-somebody' });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    assert.ok((await login('cc-made', 'made-for-somebody')).body.user.password_set_by_other_at);
  });

  it('does the same work whether or not the account exists or has hidden passwords', async () => {
    await person('cc-plain');
    await person('cc-hidden', { password_hash_root: await bcrypt.hash('the-hidden-one', 4) });
    const real = bcrypt.compare;
    const compared = async (...args) => {
      let n = 0;
      bcrypt.compare = (...a) => {
        n += 1;
        return real(...a);
      };
      try {
        const res = await login(...args);
        return { n, status: res.status };
      } finally {
        bcrypt.compare = real;
      }
    };
    const answers = [
      await compared('cc-nobody', 'wrong-password'),
      await compared('cc-plain', 'wrong-password'),
      await compared('cc-hidden', 'wrong-password'),
      await compared('cc-plain', PASSWORD),
      await compared('cc-hidden', 'the-hidden-one')
    ];
    assert.deepStrictEqual(
      answers.map((a) => a.status),
      [401, 401, 401, 200, 200]
    );
    assert.strictEqual(new Set(answers.map((a) => a.n)).size, 1, JSON.stringify(answers));
  });

  it('accepts a second-factor code for one sign-in only', async () => {
    const secret = TotpService.generateSecret(20);
    await person('cc-totp', { totp_enabled: true, totp_secret: secret });
    const code = TotpService.generateTotp(secret);
    const both = await Promise.all([
      login('cc-totp', PASSWORD, { totp_code: code }),
      login('cc-totp', PASSWORD, { totp_code: code })
    ]);
    assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 401]);
    assert.strictEqual((await login('cc-totp', PASSWORD, { totp_code: code })).status, 401);

    const pending = await login('cc-totp', PASSWORD);
    assert.strictEqual(pending.body.mfa_required, true);
    const verify = (value) =>
      request(app).post('/api/auth/mfa/verify').send({ mfa_token: pending.body.mfa_token, code: value });
    assert.strictEqual((await verify(code)).status, 401);
    const next = TotpService.generateTotp(secret, { time: Date.now() + 30_000 });
    assert.strictEqual((await verify(next)).status, 200, 'the next code signs in');
  });

  it('spends the code that confirms a new authenticator', async () => {
    await person('cc-enrol');
    const token = (await login('cc-enrol', PASSWORD)).body.token;
    const as = (call) => call.set('Authorization', `Bearer ${token}`);
    const { secret } = (await as(request(app).post('/api/auth/mfa/setup')).send({ current_password: PASSWORD })).body;
    // Left behind by an authenticator that is being replaced: it must not hold the new one back.
    await db.pool.query("UPDATE users SET totp_last_used_step = 99999999999 WHERE id = 'cc-enrol'");
    const code = TotpService.generateTotp(secret);
    const confirmed = await as(request(app).post('/api/auth/mfa/verify')).send({ code });
    assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.strictEqual((await login('cc-enrol', PASSWORD, { totp_code: code })).status, 401);
    const next = TotpService.generateTotp(secret, { time: Date.now() + 30_000 });
    assert.strictEqual((await login('cc-enrol', PASSWORD, { totp_code: next })).status, 200);
  });

  it('spends the code that allows another authenticator', async () => {
    const secret = TotpService.generateSecret(20);
    await person('cc-replace', { totp_enabled: true, totp_secret: secret });
    const code = TotpService.generateTotp(secret);
    const { token } = (await login('cc-replace', PASSWORD, { totp_code: code })).body;
    const setup = (value) =>
      request(app)
        .post('/api/auth/mfa/setup')
        .set('Authorization', `Bearer ${token}`)
        .send({ current_password: PASSWORD, current_code: value });
    assert.strictEqual((await setup(code)).status, 400, 'whoever saw the code typed and has the session gets nothing');
    assert.strictEqual((await setup(TotpService.generateTotp(secret, { time: Date.now() + 30_000 }))).status, 200);
  });

  it('a clock that was ahead does not lock people out once it is right', async () => {
    const secret = TotpService.generateSecret(20);
    const ahead = Math.floor(Date.now() / 30_000) + 1000;
    await person('cc-clock', { totp_enabled: true, totp_secret: secret, totp_last_used_step: ahead });
    const code = TotpService.generateTotp(secret);
    assert.strictEqual((await login('cc-clock', PASSWORD, { totp_code: code })).status, 200);
    assert.strictEqual((await login('cc-clock', PASSWORD, { totp_code: code })).status, 401, 'and is still good once');
  });

  it('limits the sign-ins of an address, whatever names it tries', () => {
    const script = `
      const request = require('supertest');
      const { loginAddressLimiter } = require('./middleware/rateLimit');
      const app = require('express')().use(loginAddressLimiter, (req, res) => res.end());
      (async () => {
        const seen = [];
        for (let i = 0; i < 101; i += 1) seen.push((await request(app).post('/').send({ username: 'n' + i })).status);
        console.log('SEEN ' + seen.lastIndexOf(200) + ' ' + seen[100]);
        process.exit(0);
      })();`;
    const env = {
      ...process.env,
      SOVEREIGN_RATE_LIMIT_DISABLED: 'false',
      SOVEREIGN_VALKEY_NAMESPACE: `cc-${Date.now()}`
    };
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env,
      encoding: 'utf8'
    });
    assert.match(out, /SEEN 99 429/);
  });

  describe('the control plane key', () => {
    const keyDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cp-key-'));
    const start = (dir, enrolled, more = {}) =>
      execFileSync(
        process.execPath,
        [
          '-e',
          `require('./services/ControlPlaneKeyService')
             .prepareControlPlaneKey({ query: async () => ({ rowCount: ${enrolled ? 1 : 0} }) })
             .then((k) => console.log('KEY ' + k.privateKeyHex), (e) => { console.error(e.message); process.exit(1); });`
        ],
        {
          cwd: path.join(__dirname, '..'),
          env: {
            ...process.env,
            SOVEREIGN_DATA_DIR: dir,
            SOVEREIGN_CONTROL_PLANE_KEY: '',
            SOVEREIGN_CONTROL_PLANE_PRIVATE_KEY: '',
            ...more
          },
          stdio: 'pipe',
          encoding: 'utf8'
        }
      ).match(/KEY ([0-9a-f]{64})/)[1];
    const says = (pattern) => (err) => pattern.test(String(err.stderr));

    it('is made once, whole, and kept', () => {
      const dir = keyDir();
      const key = start(dir, false);
      assert.deepStrictEqual(fs.readdirSync(dir), ['control_plane_x25519.key']);
      assert.strictEqual(fs.readFileSync(path.join(dir, 'control_plane_x25519.key'), 'utf8'), key);
      assert.strictEqual(start(dir, true), key);
    });

    it('is not made again in silence when it is missing and nodes know the old one', () => {
      const dir = keyDir();
      assert.throws(() => start(dir, true), says(/is missing.*backend_data/));
      assert.deepStrictEqual(fs.readdirSync(dir), []);
      const given = 'ab'.repeat(32);
      assert.strictEqual(start(dir, true, { SOVEREIGN_CONTROL_PLANE_KEY: given }), given);
    });

    it('says so when the setting is another key than the one that was kept', () => {
      const dir = keyDir();
      const kept = start(dir, false);
      const output = (given) =>
        spawnSync(process.execPath, ['-e', "require('./services/ControlPlaneKeyService').getControlPlaneKeypair()"], {
          cwd: path.join(__dirname, '..'),
          env: { ...process.env, SOVEREIGN_DATA_DIR: dir, SOVEREIGN_CONTROL_PLANE_KEY: given },
          encoding: 'utf8'
        });
      const another = output('ab'.repeat(32));
      assert.strictEqual(another.status, 0, another.stderr);
      const said = another.stdout + another.stderr;
      assert.match(said, /SOVEREIGN_CONTROL_PLANE_KEY is not the key in/);
      assert.ok(!said.includes(kept) && !said.includes('abab'), 'neither key is written to the log');
      const same = output(kept.toUpperCase());
      assert.doesNotMatch(same.stdout + same.stderr, /is not the key in/);
    });

    it('stops the start when it cannot be saved, read or understood', () => {
      const dir = keyDir();
      const notAFolder = path.join(dir, 'file');
      fs.writeFileSync(notAFolder, '');
      assert.throws(() => start(notAFolder, false), says(/cannot be read|could not be saved/));
      assert.throws(() => start(dir, false, { SOVEREIGN_CONTROL_PLANE_KEY: 'abc' }), says(/64 hexadecimal digits/));
      fs.mkdirSync(path.join(dir, 'control_plane_x25519.key'));
      assert.throws(() => start(dir, false), says(/cannot be read/));
    });
  });

  it('does not replace a control plane key it cannot read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-key-'));
    const file = path.join(dir, 'control_plane_x25519.key');
    fs.writeFileSync(file, 'half a key');
    const env = {
      ...process.env,
      SOVEREIGN_DATA_DIR: dir,
      SOVEREIGN_CONTROL_PLANE_KEY: '',
      SOVEREIGN_CONTROL_PLANE_PRIVATE_KEY: ''
    };
    const load = () =>
      execFileSync(process.execPath, ['-e', "require('./services/ControlPlaneKeyService').getControlPlaneKeypair()"], {
        cwd: path.join(__dirname, '..'),
        env,
        stdio: 'pipe'
      });
    assert.throws(load, (err) => /is damaged/.test(String(err.stderr)));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'half a key');
  });

  it('writes one syslog record for one event, whatever a name contains', () => {
    const line = formatSyslogRFC5424({
      event_type: 'X',
      severity: 'info',
      actor_username: 'eve" hash="0"]\n<8>1 forged',
      message: 'first\r\n<8>1 second'
    });
    assert.ok(!/[\r\n]/.test(line));
    assert.ok(line.includes('actor="eve\\" hash=\\"0\\"\\] <8>1 forged"'), line);
  });

  it('lets no foreign page in through a wildcard in production', () => {
    const config = require('../config/env');
    const { originAllowed } = require('../middleware/cors');
    const saved = config.CORS_ORIGINS;
    config.CORS_ORIGINS = ['*', 'https://console.example'];
    try {
      assert.strictEqual(originAllowed('https://evil.example', { production: true }), false);
      assert.strictEqual(originAllowed('https://console.example', { production: true }), true);
      assert.strictEqual(originAllowed('https://evil.example', { production: false }), true);
    } finally {
      config.CORS_ORIGINS = saved;
    }
  });

  it('waits for another server that is migrating the same database', async () => {
    const other = await db.pool.connect();
    try {
      await other.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
      let done = false;
      const mine = runMigrations(db.pool).then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.strictEqual(done, false);
      await other.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
      await mine;
    } finally {
      other.release();
    }
  });
});
