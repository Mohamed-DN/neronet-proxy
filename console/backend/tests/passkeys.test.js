const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { unlock } = require('../scripts/unlock-administrator');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { createApp } = require('../server');
const { setupTestDatabase } = require('./helpers/db');
const { PasskeyDevice } = require('./helpers/passkeyDevice');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const TotpService = require('../services/TotpService');
const config = require('../config/env');
const Passkeys = require('../services/Passkeys');
const DuressService = require('../services/DuressService');
const AlertService = require('../services/AlertService');
const { EXPIRED } = require('../services/PrivacyService');
const { run: firstSetup } = require('../scripts/first-setup');
const logger = require('../utils/logger');
const { settleAuditWrites } = require('../utils/audit');

const origin = 'http://localhost:8081';

describe('Signing in with a passkey (ADR 0099)', () => {
  let db, app, before2fa;
  const q = (sql, args) => db.pool.query(sql, args);

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    before2fa = process.env.SOVEREIGN_MFA_MANDATORY;
  });
  beforeEach(() => {
    process.env.SOVEREIGN_MFA_MANDATORY = 'off';
  });
  after(async () => {
    if (before2fa === undefined) delete process.env.SOVEREIGN_MFA_MANDATORY;
    else process.env.SOVEREIGN_MFA_MANDATORY = before2fa;
    if (db) await db.cleanup();
  });

  async function person({ secret = null, role = 'user' } = {}) {
    const id = `usr-pk-${crypto.randomUUID().slice(0, 8)}`;
    await q(
      `INSERT INTO users(id,username,email,password_hash,role,status,organization_id,totp_enabled,totp_secret)
       VALUES($1,$1,$2,$3,$4,'active','org-default',$5,$6)`,
      [id, `${id}@test.local`, OWN_PASSWORD_HASH, role, Boolean(secret), secret]
    );
    return id;
  }
  async function signedIn(id, more = {}) {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: id, password: OWN_PASSWORD, ...more });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  }
  const cookiesOf = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');
  const post = (url, body, { token, cookie, from = origin } = {}) => {
    const call = request(app).post(`/api${url.startsWith('/sign-in') ? '/auth' : ''}/passkeys${url}`);
    if (from) call.set('Origin', from);
    if (token) call.set('Authorization', `Bearer ${token}`);
    if (cookie) call.set('Cookie', cookie);
    return call.send(body);
  };
  const askToAdd = (token, more = {}) => post('/start', { current_password: OWN_PASSWORD, ...more }, { token });
  async function add(token, { device = new PasskeyDevice({ origin }), name = 'Phone', ...how } = {}) {
    const asked = await askToAdd(token);
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    const answer = { response: device.make(asked.body, how), name };
    const res = await post('/', answer, { token, cookie: cookiesOf(asked) });
    return { res, device, asked, answer };
  }
  async function enter(device, how = {}) {
    const asked = await post('/sign-in/start', {});
    assert.equal(asked.status, 200);
    device.uses += how.counts ?? 0;
    const answer = { response: device.sign(asked.body, how) };
    const cookie = cookiesOf(asked);
    return { res: await post('/sign-in', answer, { cookie }), answer, cookie };
  }
  const plant = (id, n = 1) =>
    q(
      `INSERT INTO passkeys (id, user_id, credential_id, handle, public_key, host, name)
       SELECT gen_random_uuid(), $1, gen_random_uuid(), 'h', '\\x00', 'localhost', 'k' FROM generate_series(1, $2::int)`,
      [id, n]
    );
  const refused = (res, status, code) =>
    assert.deepEqual([res.status, res.body.code ?? null, res.body.token], [status, code, undefined]);
  const mine = (token, host = 'localhost') =>
    request(app).get('/api/passkeys').query({ host }).set('Authorization', `Bearer ${token}`);
  const me = (token) => request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

  it('opens the ordinary session without a name, a password or a code', async () => {
    const secret = TotpService.generateSecret();
    const id = await person({ secret });
    // This account can open more with another password: a passkey does not, and does not say so.
    await q('UPDATE users SET password_hash_root = $2 WHERE id = $1', [id, OWN_PASSWORD_HASH.replace(/.$/, '.')]);
    process.env.SOVEREIGN_MFA_MANDATORY = 'all';
    const token = await signedIn(id, { totp_code: TotpService.generateTotp(secret) });

    refused(await askToAdd(token), 400, 'second_factor_required');
    refused(await askToAdd(token, { totp_code: '000000' }), 400, 'second_factor_invalid');
    // The next one and never the one before: that is too old when thirty seconds end between two lines.
    const code = TotpService.generateTotp(secret, { time: Date.now() + 30_000 });
    const asked = await askToAdd(token, { totp_code: code });
    assert.equal(asked.status, 200);
    assert.equal(asked.body.rp.id, 'localhost');
    assert.equal(asked.body.authenticatorSelection.userVerification, 'required');
    assert.equal(Buffer.from(asked.body.user.id, 'base64url').length, 32);
    refused(await askToAdd(token, { totp_code: code }), 400, 'second_factor_invalid');

    const device = new PasskeyDevice({ origin });
    const made = await post(
      '/',
      { response: device.make(asked.body), name: ' My\u202e phone ' },
      { token, cookie: cookiesOf(asked) }
    );
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.name, 'My phone');
    assert.equal(made.body.synced, true);
    assert.deepEqual((await q('SELECT transports FROM passkeys WHERE id = $1', [made.body.id])).rows[0].transports, [
      'internal',
      'hybrid'
    ]);

    const { res } = await enter(device);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.user.id, id);
    assert.equal(res.body.user.compartment_access, 'standard');
    assert.equal(jwt.decode(res.body.token).compartment_access, 'standard');
    assert.equal((await me(res.body.token)).status, 200);

    const list = await mine(token);
    // Nothing that differs with the other passwords of the account.
    assert.deepEqual(Object.keys(list.body).sort(), ['code_needed', 'not_now', 'passkeys']);
    assert.deepEqual([list.body.code_needed, list.body.not_now], [true, null]);
    assert.ok(list.body.passkeys[0].last_used_at);
    assert.equal(JSON.stringify(list.body).includes('handle'), false);

    // Offered only at the name where there are some, and never at one that is not the console's.
    const offer = async (host) => (await request(app).get('/api/auth/passkeys/offer').query({ host })).body.offered;
    assert.deepEqual(
      [await offer('localhost'), await offer('127.0.0.1'), await offer('evil.example'), await offer()],
      [true, false, false, false]
    );
    assert.equal((await mine(token, '127.0.0.1')).body.not_now, 'passkey_not_here');

    // The console moved to another name: those of the old one are neither offered nor taken.
    await q("UPDATE passkeys SET host = 'old.example.org' WHERE id = $1", [made.body.id]);
    assert.equal(await offer('old.example.org'), false);
    refused((await enter(device)).res, 401, 'passkey_unknown');
  });

  it('asks for the password and leaves nothing behind for a session alone', async () => {
    const id = await person();
    const token = await signedIn(id);
    refused(await post('/start', {}, { token }), 400, 'own_password_needed');
    refused(await post('/start', { current_password: 'wrong' }, { token }), 400, 'own_password_wrong');
    refused(await post('/start', { current_password: OWN_PASSWORD }), 401, null);
    await settleAuditWrites();
    const { rowCount } = await q(
      "SELECT 1 FROM audit_events WHERE event_type = 'AUTH_PASSKEY_ADD_REJECTED' AND actor_user_id = $1",
      [id]
    );
    assert.equal(rowCount, 1);
    process.env.SOVEREIGN_MFA_MANDATORY = 'all';
    refused(await askToAdd(token), 403, 'authenticator_first');
    assert.equal((await mine(token)).body.not_now, 'authenticator_first');
    process.env.SOVEREIGN_MFA_MANDATORY = 'off';

    // Whoever chose the password could have come in with it too.
    await q('UPDATE users SET password_set_by_other_at = NOW() WHERE id = $1', [id]);
    refused(await askToAdd(token), 403, 'own_password_first');
    assert.equal((await mine(token)).body.not_now, 'own_password_first');
  });

  it('adds nothing when the account or the session changed since the question', async () => {
    const id = await person();
    const token = await signedIn(id);
    const begin = async (by) => {
      const asked = await askToAdd(by);
      assert.equal(asked.status, 200);
      const answer = { response: new PasskeyDevice({ origin }).make(asked.body), name: 'x' };
      return () => post('/', answer, { token: by, cookie: cookiesOf(asked) });
    };
    const late = await begin(token);
    await q("UPDATE users SET role = 'admin' WHERE id = $1", [id]);
    refused(await late(), 400, 'passkey_question_over');

    // The session ends after the request was let in, or the answer comes for somebody else.
    const asked = await askToAdd(token);
    const finish = (actor) =>
      Passkeys.finishAdding(actor, {
        sealed: cookiesOf(asked).split('=')[1],
        response: new PasskeyDevice({ origin }).make(asked.body),
        name: 'x',
        origin
      });
    const { sid } = jwt.decode(token);
    const other = await person();
    await q("UPDATE users SET role = 'admin' WHERE id = $1", [other]);
    await assert.rejects(finish({ id: other, sessionId: sid }), { code: 'passkey_question_over' });
    await q('UPDATE console_sessions SET revoked_at = NOW() WHERE user_id = $1', [id]);
    await assert.rejects(finish({ id, sessionId: sid }), { status: 401 });
    assert.equal((await q('SELECT 1 FROM passkeys WHERE user_id = $1', [id])).rowCount, 0);
  });

  it('counts as a check-in of the dead man switch of its person', async () => {
    const id = await person();
    const { device } = await add(await signedIn(id));
    await q(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at,
                                    counted_deadline_at)
       VALUES ('dms-' || $1, $1, 'personal_user', '', 864000, NOW() + INTERVAL '2 days', NOW() + INTERVAL '1 day')`,
      [id]
    );
    assert.equal((await enter(device, { counts: 1 })).res.status, 200);
    const { rows } = await q(
      `SELECT next_deadline_at > NOW() + INTERVAL '9 days' AS again, counted_deadline_at FROM dead_man_switch WHERE user_id = $1`,
      [id]
    );
    assert.deepEqual(rows, [{ again: true, counted_deadline_at: null }]);
  });

  it('does not count when it was made with a password that does not, and nothing says so', async () => {
    const id = await person();
    await q('UPDATE users SET password_hash_stealth_wipe = $2 WHERE id = $1', [
      id,
      bcrypt.hashSync('duress-Word-1', 4)
    ]);
    const token = await signedIn(id);
    const asked = await askToAdd(token, { current_password: 'duress-Word-1' });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    // The cookie can be read by whoever holds the browser.
    const readable = JSON.parse(Buffer.from(cookiesOf(asked).split('.')[1], 'base64url').toString());
    const usual = JSON.parse(Buffer.from(cookiesOf(await askToAdd(token)).split('.')[1], 'base64url').toString());
    assert.deepEqual(Object.keys(readable), Object.keys(usual));
    assert.equal(readable.by.length, usual.by.length);
    const device = new PasskeyDevice({ origin });
    const made = await post(
      '/',
      { response: device.make(asked.body), name: 'Forced' },
      { token, cookie: cookiesOf(asked) }
    );
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(Object.keys(made.body).sort(), ['created_at', 'host', 'id', 'last_used_at', 'name', 'synced']);
    await q(
      `INSERT INTO dead_man_switch (id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds, next_deadline_at)
       VALUES ('dms-' || $1, $1, 'personal_user', '', 864000, NOW() + INTERVAL '1 day')`,
      [id]
    );
    const { res } = await enter(device, { counts: 1 });
    assert.equal(res.status, 200);
    const button = await request(app)
      .post('/api/nuke/personal-dms/heartbeat')
      .set('Authorization', `Bearer ${res.body.token}`);
    assert.equal(button.status, 200, JSON.stringify(button.body));
    const { rows } = await q(
      `SELECT next_deadline_at > NOW() + INTERVAL '9 days' AS shown, counted_deadline_at < NOW() + INTERVAL '2 days' AS kept
         FROM dead_man_switch WHERE user_id = $1`,
      [id]
    );
    assert.deepEqual(rows, [{ shown: true, kept: true }]);
  });

  it('answers one question once, for whoever asked it, and only the kind it is', async () => {
    const [a, b] = [await person(), await person()];
    const [tokenA, tokenB] = [await signedIn(a), await signedIn(b)];
    const { device, asked, answer, res } = await add(tokenA);
    assert.equal(res.status, 201);
    refused(await post('/', answer, { token: tokenA, cookie: cookiesOf(asked) }), 400, 'passkey_question_over');
    refused(await post('/', answer, { token: tokenA }), 400, 'passkey_question_over');

    // A question for one person, answered in the session of another, or in another session of the same.
    const other = new PasskeyDevice({ origin });
    const question = await askToAdd(tokenA);
    const wrong = { response: other.make(question.body), name: 'x' };
    refused(await post('/', wrong, { token: tokenB, cookie: cookiesOf(question) }), 400, 'passkey_question_over');
    const again = await signedIn(a);
    refused(await post('/', wrong, { token: again, cookie: cookiesOf(question) }), 400, 'passkey_question_over');

    // The question of one kind under the name of the other.
    const swapped = cookiesOf(question).replace('neronet_new_passkey', 'neronet_passkey');
    const signs = device.sign({ challenge: question.body.challenge, rpId: 'localhost' });
    refused(await post('/sign-in', { response: signs }, { cookie: swapped }), 400, 'passkey_question_over');

    const first = await enter(device);
    assert.equal(first.res.status, 200);
    refused(await post('/sign-in', first.answer, { cookie: first.cookie }), 400, 'passkey_question_over');

    // At the same moment only one of two gets in.
    const start = await post('/sign-in/start', {});
    const both = { response: device.sign(start.body) };
    const twice = await Promise.all([1, 2].map(() => post('/sign-in', both, { cookie: cookiesOf(start) })));
    assert.deepEqual(twice.map((r) => r.status).sort(), [200, 400]);
  });

  it('remembers what was answered until the question is surely over', async () => {
    const add = (ago) =>
      q('INSERT INTO passkey_questions_used VALUES (gen_random_uuid(), NOW() - $1::interval) RETURNING id', [ago]);
    const [fresh, old] = [(await add('5 minutes')).rows[0].id, (await add('2 hours')).rows[0].id];
    for (const statement of EXPIRED) await q(statement);
    const { rows } = await q('SELECT id FROM passkey_questions_used WHERE id IN ($1, $2)', [fresh, old]);
    assert.deepEqual(rows, [{ id: fresh }]);
  });

  it('is not a session, and a session is not a question', async () => {
    const asked = await post('/sign-in/start', {});
    const sealed = cookiesOf(asked).split('=')[1];
    assert.equal((await me(sealed)).status, 401);
    const id = await person();
    const token = await signedIn(id);
    const { device } = await add(token);
    const response = device.sign(asked.body);
    // Nor what the key of the sessions signed, whatever it says.
    const like = jwt.sign(jwt.decode(sealed), config.JWT_SECRET);
    for (const cookie of [token, like]) {
      refused(
        await post('/sign-in', { response }, { cookie: `neronet_passkey=${cookie}` }),
        400,
        'passkey_question_over'
      );
    }
    assert.equal((await post('/sign-in', { response }, { cookie: `neronet_passkey=${sealed}` })).status, 200);
  });

  it('refuses another address, a page inside a page, and a device that did not check the person', async (t) => {
    const token = await signedIn(await person());
    const { device } = await add(token);
    refused(await post('/sign-in/start', {}, { from: 'https://evil.example' }), 403, 'foreign_origin');
    // Also by itself, without the guard in front of every route.
    await assert.rejects(Passkeys.startSignIn('https://evil.example'), { code: 'passkey_not_here' });
    // No name of the console, or one made of numbers.
    for (const from of [null, 'http://127.0.0.1:8081']) {
      refused(await post('/sign-in/start', {}, { from }), 403, 'passkey_not_here');
    }
    for (const how of [
      { said: { origin: 'https://evil.example' } },
      { said: { crossOrigin: true } },
      { said: { crossOrigin: true, topOrigin: origin } },
      { said: { more: 'x'.repeat(20_000) } },
      { said: { challenge: 'AAAA' } },
      { said: { type: 'webauthn.create' } },
      { flags: 0x19 }, // present, not checked
      { handle: Buffer.from('somebody').toString('base64url') },
      { handle: undefined, said: { origin: 'null' } }
    ]) {
      refused((await enter(device, how)).res, 401, 'passkey_unknown');
    }
    refused((await enter(new PasskeyDevice({ origin }))).res, 401, 'passkey_unknown');
    for (const response of [null, 'x', { id: 5 }, { id: device.id.toString('base64url') }]) {
      const asked = await post('/sign-in/start', {});
      refused(await post('/sign-in', { response }, { cookie: cookiesOf(asked) }), 401, 'passkey_unknown');
    }

    const cert = new Map([
      ['alg', -7],
      ['sig', Buffer.alloc(8)],
      ['x5c', [Buffer.alloc(8)]]
    ]);
    // Only the first ones reach the library, which says why in the log of the server.
    const warn = t.mock.method(logger, 'warn', () => {});
    const refusals = async (hows) => {
      for (const how of hows) refused((await add(token, how)).res, 400, 'passkey_not_made');
      const said = warn.mock.callCount();
      warn.mock.resetCalls();
      return said;
    };
    assert.equal(await refusals([{ said: { origin: 'https://evil.example' } }, { flags: 0x19 }]), 2);
    // A page inside a page, and one with the statement of a maker: no certificate is read, and nobody is called.
    const unread = [
      { said: { crossOrigin: true } },
      { said: { more: 'x'.repeat(20_000) } },
      { format: 'packed', statement: cert },
      { format: 'tpm' },
      { format: 'android-safetynet' }
    ];
    assert.equal(await refusals(unread), 0);
    assert.equal((await add(token, { ownWord: true })).res.status, 201);
  });

  it('refuses a key that did not count up, says so in the log, and leaves the key to its person', async () => {
    const id = await person();
    const { device } = await add(await signedIn(id));
    assert.equal((await enter(device, { counts: 5 })).res.status, 200);
    refused((await enter(device)).res, 401, 'passkey_copied');
    device.uses = 2;
    refused((await enter(device)).res, 401, 'passkey_copied');
    await settleAuditWrites();
    const { rows } = await q("SELECT severity FROM audit_events WHERE event_type = 'AUTH_PASSKEY_COPIED'");
    assert.deepEqual(rows, [{ severity: 'critical' }, { severity: 'critical' }]);
    device.uses = 5;
    assert.equal((await enter(device, { counts: 1 })).res.status, 200);

    // The device and its copy at the same moment.
    const both = await Promise.all([1, 2].map(() => post('/sign-in/start', {})));
    device.uses = 7;
    const answers = both.map((asked) => ({ response: device.sign(asked.body), cookie: cookiesOf(asked) }));
    // Held until both have read the key.
    const holder = await db.pool.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [id]);
    const coming = Promise.all(answers.map(({ response, cookie }) => post('/sign-in', { response }, { cookie })));
    const waiting = async () =>
      (await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'"))
        .rowCount;
    for (let i = 0; i < 100 && (await waiting()) < 2; i++) await new Promise((done) => setTimeout(done, 20));
    await holder.query('COMMIT');
    holder.release();
    const came = await coming;
    assert.deepEqual(came.map((r) => r.status).sort(), [200, 401]);
  });

  it('ends with every new password but the one the person chose, with a reset and with a destroyed account', async () => {
    const admin = await signedIn(await person({ role: 'super-admin' }));
    const count = async (id) => (await q('SELECT 1 FROM passkeys WHERE user_id = $1', [id])).rowCount;
    const put = (token, id, body) =>
      request(app).put(`/api/users/${id}`).set('Authorization', `Bearer ${token}`).send(body);
    const withKey = async () => {
      const id = await person();
      const token = await signedIn(id);
      const { device, res } = await add(token);
      assert.equal(res.status, 201);
      return { id, token, device };
    };

    const own = await withKey();
    const changed = await put(own.token, own.id, { password: 'Another-pass-77', current_password: OWN_PASSWORD });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(await count(own.id), 1);
    assert.equal((await enter(own.device)).res.status, 200);
    const tiers = await request(app)
      .post('/api/auth/setup-passwords')
      .set('Authorization', `Bearer ${own.token}`)
      .send({ current_password: 'Another-pass-77', pwd_standard: 'Another-pass-78' });
    assert.equal(tiers.status, 200, JSON.stringify(tiers.body));
    assert.equal(await count(own.id), 1);

    // By an administrator, twice. With the password they chose no passkey is added.
    const one = await withKey();
    for (const [password, chosen] of [
      ['Another-pass-81', 'Another-pass-82'],
      ['Another-pass-83', 'Another-pass-84']
    ]) {
      const reset = await put(admin, one.id, { password, current_password: OWN_PASSWORD });
      assert.equal(reset.status, 200, JSON.stringify(reset.body));
      assert.equal(await count(one.id), 0);
      refused((await enter(one.device)).res, 401, 'passkey_unknown');
      const login = await request(app).post('/api/auth/login').send({ username: one.id, password });
      const by = { token: login.body.token };
      refused(await post('/start', { current_password: password }, by), 403, 'own_password_first');
      assert.equal((await put(by.token, one.id, { password: chosen, current_password: password })).status, 200);
      const asked = await post('/start', { current_password: chosen }, by);
      const answer = { response: one.device.make(asked.body), name: 'n' };
      assert.equal((await post('/', answer, { ...by, cookie: cookiesOf(asked) })).status, 201);
      assert.equal(await count(one.id), 1);
    }

    // The authenticator taken away, also a second time.
    const two = await withKey();
    await q('UPDATE users SET authenticator_reset_at = NOW() WHERE id = $1', [two.id]);
    assert.equal(await count(two.id), 0);
    await plant(two.id);
    assert.equal(await count(two.id), 1);
    await q("UPDATE users SET authenticator_reset_at = NOW() + INTERVAL '1 second' WHERE id = $1", [two.id]);
    assert.equal(await count(two.id), 0);

    // Destroyed under threat, and unlocked again on the server.
    const three = await withKey();
    await q("UPDATE users SET role = 'super-admin' WHERE id = $1", [three.id]);
    const others = 'UPDATE users SET role = $2 WHERE role = $1 AND id <> $3';
    await q(others, ['super-admin', 'admin', three.id]);
    await DuressService.wipeOwnAccount((await q('SELECT * FROM users WHERE id = $1', [three.id])).rows[0]);
    const { status } = (await q('SELECT status FROM users WHERE id = $1', [three.id])).rows[0];
    assert.equal(status, 'revoked');
    assert.equal(await count(three.id), 0);
    await plant(three.id);
    assert.ok((await unlock(three.id, { anyway: true })).password);
    assert.equal(await count(three.id), 0);

    // Blocked for good, with the password as it was.
    const five = await withKey();
    await q("UPDATE users SET status = 'revoked' WHERE id = $1", [five.id]);
    assert.equal(await count(five.id), 0);

    // The first account, given its name and password on the server.
    await q('DELETE FROM console_sessions WHERE user_id = $1', ['usr-admin']);
    await q("UPDATE users SET role = 'super-admin', totp_enabled = FALSE WHERE id = 'usr-admin'");
    await plant('usr-admin');
    const setup = await firstSetup(JSON.stringify({ username: 'first', password: 'A-long-password-1' }));
    assert.equal(setup.account, 'set', JSON.stringify(setup));
    assert.equal(await count('usr-admin'), 0);

    // A password written by a script on the server, which says nothing.
    const four = await withKey();
    await q('UPDATE users SET password_hash = $2 WHERE id = $1', [four.id, OWN_PASSWORD_HASH.replace(/.$/, '/')]);
    assert.equal(await count(four.id), 0);
  });

  it('is refused like a password for a blocked account and for one that comes in through the shared sign-in', async () => {
    const id = await person();
    const token = await signedIn(id);
    const { device } = await add(token);
    await q("UPDATE users SET status = 'suspended' WHERE id = $1", [id]);
    refused((await enter(device)).res, 403, 'suspended');
    await q("UPDATE users SET status = 'active' WHERE id = $1", [id]);
    assert.equal((await enter(device)).res.status, 200);

    const ProviderSessions = require('../services/ProviderSessions');
    const really = ProviderSessions.passwordIsClosed;
    ProviderSessions.passwordIsClosed = async () => 'use_shared_sign_in';
    try {
      assert.equal((await mine(token)).body.not_now, 'use_shared_sign_in');
      refused((await enter(device)).res, 403, 'use_shared_sign_in');
      refused(await askToAdd(token), 403, 'use_shared_sign_in');
    } finally {
      ProviderSessions.passwordIsClosed = really;
    }
  });

  it('takes its sessions with it when it is removed, and only its own', async () => {
    const id = await person();
    const token = await signedIn(id);
    const { device, res } = await add(token);
    const lost = (await enter(device)).res.body.token;
    const here = (await enter(device)).res.body.token;
    const remove = (key, by) => request(app).delete(`/api/passkeys/${key}`).set('Authorization', `Bearer ${by}`);

    refused(await remove(res.body.id, await signedIn(await person())), 404, 'no_such_passkey');
    refused(await remove('nonsense', token), 404, 'no_such_passkey');
    assert.equal((await remove(res.body.id, here)).status, 204);
    assert.deepEqual([(await me(lost)).status, (await me(here)).status, (await me(token)).status], [401, 200, 200]);
    refused((await enter(device)).res, 401, 'passkey_unknown');
    assert.equal((await signedIn(id)).length > 0, true, 'the password still opens the account');
  });

  it('is told to its person as an alert, and nobody has more than ten', async () => {
    const id = await person();
    const token = await signedIn(id);
    await add(token);
    const open = (await q(AlertService.OPEN, [true, AlertService.EXIT_ROLES])).rows;
    assert.deepEqual(open.filter((f) => f.kind === 'passkey' && f.about === id).length, 1);

    await plant(id, 9);
    refused(await askToAdd(token), 409, 'passkeys_full');
    assert.equal((await mine(token)).body.not_now, 'passkeys_full');
    await q("DELETE FROM passkeys WHERE id = (SELECT id FROM passkeys WHERE user_id = $1 AND name = 'k' LIMIT 1)", [
      id
    ]);
    // Two asked while there was room for one.
    const asked = [await askToAdd(token), await askToAdd(token)];
    const made = [];
    for (const one of asked) {
      const answer = { response: new PasskeyDevice({ origin }).make(one.body), name: 'x' };
      made.push((await post('/', answer, { token, cookie: cookiesOf(one) })).status);
    }
    assert.deepEqual(made, [201, 409]);
  });

  it('works with the sign-in of the browser that only the server selects', async () => {
    const id = await person();
    const { device } = await add(await signedIn(id));
    const protocol = { 'X-NeroNet-Browser-Protocol': '2', Origin: origin };
    const context = crypto.randomUUID();
    const opened = await request(app).post('/api/auth/browser/context').set(protocol).send({ context_id: context });
    const headers = { ...protocol, 'X-NeroNet-Browser-Context': context };
    const asked = await request(app).post('/api/auth/passkeys/sign-in/start').set(headers).send({});
    const cookie = `${cookiesOf(opened)}; ${cookiesOf(asked)}`;
    const operation = {
      operation_id: crypto.randomUUID(),
      intent: '1',
      kind: 'login',
      expected_issuance_id: null,
      successor_issuance_id: crypto.randomUUID()
    };
    const begun = await request(app)
      .post('/api/auth/browser/intent')
      .set(headers)
      .set('Cookie', cookie)
      .send(operation);
    assert.ok(begun.status < 300, JSON.stringify(begun.body));
    const res = await request(app)
      .post('/api/auth/passkeys/sign-in')
      .set(headers)
      .set('Cookie', cookie)
      .send({ response: device.sign(asked.body), operation_id: operation.operation_id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.token, undefined);
    assert.equal(res.body.candidate.issuance_id, operation.successor_issuance_id);
    assert.equal(res.body.user.id, id);
  });
});
