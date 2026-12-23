const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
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
    const { secret } = (await as(request(app).post('/api/auth/mfa/setup')).send({})).body;
    // Left behind by an authenticator that is being replaced: it must not hold the new one back.
    await db.pool.query("UPDATE users SET totp_last_used_step = 99999999999 WHERE id = 'cc-enrol'");
    const code = TotpService.generateTotp(secret);
    const confirmed = await as(request(app).post('/api/auth/mfa/verify')).send({ code });
    assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.strictEqual((await login('cc-enrol', PASSWORD, { totp_code: code })).status, 401);
    const next = TotpService.generateTotp(secret, { time: Date.now() + 30_000 });
    assert.strictEqual((await login('cc-enrol', PASSWORD, { totp_code: next })).status, 200);
  });

  it('does not replace a control plane key it cannot read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-key-'));
    const file = path.join(dir, 'control_plane_x25519.key');
    fs.writeFileSync(file, 'half a key');
    const env = { ...process.env, SOVEREIGN_DATA_DIR: dir, SOVEREIGN_CONTROL_PLANE_PRIVATE_KEY: '' };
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
