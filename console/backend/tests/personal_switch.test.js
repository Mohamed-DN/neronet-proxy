// A person's own dead man's switch (ADR 0101): set and turned off with the own password, checked in by signing in, and a
// reminder to that person alone before it runs out.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { refreshCookie } = require('./helpers/refreshCookie');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const NukeEngine = require('../modules/nuke/NukeEngine');
const TotpService = require('../services/TotpService');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const { wordsOf } = require('../services/alertWords');

const OPENING = 'opening-Word-1';
const DURESS = 'duress-Word-1';
const DAY = 86_400;
const SETUP = '/api/nuke/personal-dms/setup';
const STATUS = '/api/nuke/personal-dms/status';
const OFF = '/api/nuke/personal-dms/off';

describe("A person's own dead man's switch", () => {
  let db;
  let app;
  let heard = [];
  const query = (sql, params) => db.pool.query(sql, params);
  const send = (token, method, url, body) => {
    const req = request(app)[method](url);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };

  async function person(id, orgRole) {
    await query(
      `INSERT INTO users (id, username, email, password_hash, password_hash_root, password_hash_stealth_wipe, role,
                          organization_id)
       VALUES ($1::text, $1::text, $1::text || '@example.test', $2, $3, $4, 'user', 'org-default')`,
      [id, OWN_PASSWORD_HASH, bcrypt.hashSync(OPENING, 4), bcrypt.hashSync(DURESS, 4)]
    );
    await query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-' || $1::text, $1::text, 'org-default', $2)",
      [id, orgRole]
    );
  }

  const login = (username, password = OWN_PASSWORD) => send(null, 'post', '/api/auth/login', { username, password });
  async function signIn(username, password) {
    const res = await login(username, password);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.token;
  }
  const setUp = (token, days, more = {}) =>
    send(token, 'post', SETUP, { current_password: OWN_PASSWORD, heartbeat_interval_seconds: days * DAY, ...more });
  const row = async (id) =>
    (await query("SELECT * FROM dead_man_switch WHERE user_id = $1 AND switch_tier = 'personal_user'", [id])).rows[0];
  /** Half of its ten days are gone. */
  const age = (id) =>
    query(
      `UPDATE dead_man_switch SET last_heartbeat_at = NOW() - INTERVAL '5 days', next_deadline_at = NOW() + INTERVAL '5 days'
        WHERE user_id = $1`,
      [id]
    );
  const isNew = (deadline) => deadline - Date.now() > 9 * DAY * 1000;
  const shownAgain = async (id) => isNew((await row(id)).next_deadline_at);
  const countedAgain = async (id) => {
    const { counted_deadline_at: counted, next_deadline_at: shown } = await row(id);
    return isNew(counted ?? shown);
  };
  const lines = async (kind) => {
    await settleAuditWrites();
    return (await query('SELECT actor_username, message FROM audit_events WHERE event_type = $1', [kind])).rows;
  };

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await person('ps-anna', 'member');
    await person('ps-boss', 'owner');
    await person('ps-chief', 'admin');
    await person('ps-code', 'member');
    AlertService.setPush(async (subscription, message) => {
      heard.push([subscription.endpoint.split('/').at(-1), message]);
      return 'sent';
    });
  });

  after(async () => {
    AlertService.setPush(null);
    await settleAuditWrites();
    closeValkey();
    if (db) await db.cleanup();
  });

  beforeEach(() => {
    heard = [];
  });

  it('is set with the own password and a number of seconds, and stores no passphrase', async () => {
    const token = await signIn('ps-anna');
    const wrong = await setUp(token, 30, { current_password: 'not-a-Word-1' });
    assert.deepStrictEqual([wrong.status, wrong.body.code], [400, 'own_password_wrong']);
    for (const seconds of [undefined, 0, -DAY, 1.5, 3651 * DAY]) {
      const res = await setUp(token, 30, { heartbeat_interval_seconds: seconds });
      assert.equal(res.status, 400, `${seconds}`);
    }
    assert.equal(await row('ps-anna'), undefined);

    // What an older page sends along is not taken.
    const res = await setUp(token, 30, { passphrase: 'a-phrase', steganography_secret: 'a-secret' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const stored = await row('ps-anna');
    assert.deepStrictEqual([stored.passphrase_hash, stored.steganography_secret], ['', null]);
    assert.equal(Number(stored.heartbeat_interval_seconds), 30 * DAY);
    assert.deepStrictEqual(await lines('NUKE_PERSONAL_SET'), [
      { actor_username: 'ps-anna', message: "Dead man's switch of ps-anna turned on: 30 day(s) without a check-in" }
    ]);
  });

  it('sets and calls off the deletion on a date, says each in the log once, and why it would be refused', async () => {
    await person('ps-dated', 'member');
    const token = await signIn('ps-dated');
    const url = (what) => `/api/nuke/user/${what}`;
    const day = '2099-03-05T00:00:00.000Z';
    const body = { scheduled_deletion_at: day };
    // A session alone sets no date.
    assert.equal((await send(token, 'post', url('schedule'), body)).status, 400);
    assert.equal((await send(token, 'get', url('status'))).body.active, false);
    assert.equal((await send(token, 'post', url('schedule'), { ...body, current_password: OWN_PASSWORD })).status, 200);
    const shown = (await send(token, 'get', url('status'))).body;
    assert.deepStrictEqual(
      [shown.active, new Date(shown.scheduled_deletion_at).toISOString(), shown.warning],
      [true, day, undefined]
    );
    assert.equal((await send(token, 'post', url('cancel-scheduled'), {})).status, 400);
    for (const was of [true, false]) {
      const off = await send(token, 'post', url('cancel-scheduled'), { current_password: OWN_PASSWORD });
      assert.deepStrictEqual([off.status, off.body.was_set], [200, was]);
    }
    assert.deepStrictEqual(await lines('USER_DELETION_SET'), [
      { actor_username: 'ps-dated', message: `ps-dated set the deletion of their account for ${day}` }
    ]);
    assert.deepStrictEqual(await lines('USER_DELETION_OFF'), [
      { actor_username: 'ps-dated', message: 'ps-dated called off the deletion of their account' }
    ]);

    await query("DELETE FROM users WHERE id = 'ps-dated'");
  });

  it('shows a day called off or put later with a password that does not count, and goes on with the earlier one', async () => {
    await person('ps-held', 'member');
    const own = await signIn('ps-held');
    const forced = await signIn('ps-held', DURESS);
    const url = (what) => `/api/nuke/user/${what}`;
    const at = (days) => new Date(Date.UTC(2099, 0, 1 + days)).toISOString();
    const set = (token, days, current_password = OWN_PASSWORD) =>
      send(token, 'post', url('schedule'), { scheduled_deletion_at: at(days), current_password });
    const off = (token, current_password = OWN_PASSWORD) =>
      send(token, 'post', url('cancel-scheduled'), { current_password });
    const shown = async (token) => {
      const { active, scheduled_deletion_at: day } = (await send(token, 'get', url('status'))).body;
      const state = (await send(token, 'get', '/api/nuke/state')).body.tier1_scheduled_kill.scheduled_deletion_at;
      assert.deepStrictEqual(state, day);
      assert.equal(active, day !== null);
      return day && new Date(day).toISOString();
    };
    const both = async () => [await shown(own), await shown(forced)];

    await set(own, 10);
    assert.deepStrictEqual(await both(), [at(10), at(10)]);
    // Called off as it seems: the same answer as to the own password.
    const said = await off(forced, DURESS);
    assert.deepStrictEqual(await both(), [at(10), null]);
    await set(own, 10);
    const really = await off(own);
    assert.deepStrictEqual([said.status, said.body], [really.status, really.body]);
    assert.deepStrictEqual(await both(), [null, null]);

    // Later: only shown. Earlier: acts.
    await set(own, 10);
    await set(forced, 20, DURESS);
    assert.deepStrictEqual(await both(), [at(10), at(20)]);
    await off(forced, DURESS);
    assert.deepStrictEqual(await both(), [at(10), null]);
    await set(forced, 5, DURESS);
    assert.deepStrictEqual(await both(), [at(5), at(5)]);

    // The password decides, not the session it is typed in.
    await off(forced);
    assert.deepStrictEqual(await both(), [null, null]);

    // An older server writes the day that is shown, and nothing else: that is the person's word.
    for (const day of [null, at(30)]) {
      await set(own, 10);
      await off(forced, DURESS);
      await query("UPDATE users SET scheduled_deletion_at = $1 WHERE id = 'ps-held'", [day]);
      assert.deepStrictEqual(await both(), [day, day]);
    }

    // On the day the account goes, although the page said otherwise.
    await set(own, 10);
    await off(forced, DURESS);
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.equal((await query("SELECT 1 FROM users WHERE id = 'ps-held'")).rowCount, 1);
    await query(
      "UPDATE users SET kept_deletion_at = NOW() - INTERVAL '1 minute', deletion_writes = deletion_writes + 1 WHERE id = 'ps-held'"
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.equal((await query("SELECT 1 FROM users WHERE id = 'ps-held'")).rowCount, 0);
  });

  it('empties what an earlier version stored in readable form, and leaves the rest', async () => {
    await query("UPDATE dead_man_switch SET steganography_secret = 'kept-readable' WHERE user_id = 'ps-anna'");
    await query(fs.readFileSync(path.join(__dirname, '../db/migrations/161_personal_switch_no_phrase.sql'), 'utf8'));
    const stored = await row('ps-anna');
    assert.deepStrictEqual([stored.steganography_secret, stored.status], [null, 'active']);
  });

  it('says the same things to the page and in the state of the three switches', async () => {
    const token = await signIn('ps-anna');
    const status = (await send(token, 'get', STATUS)).body;
    assert.deepStrictEqual(Object.keys(status).sort(), [
      'configured',
      'heartbeat_interval_seconds',
      'last_heartbeat_at',
      'next_deadline_at',
      'ran_out_without_effect',
      'reminder_heard',
      'seconds_remaining',
      'status'
    ]);
    assert.deepStrictEqual(
      [status.configured, status.ran_out_without_effect, status.reminder_heard],
      [true, false, false]
    );
    const state = (await send(token, 'get', '/api/nuke/state')).body.tier1b_personal_dms;
    assert.deepStrictEqual(Object.keys(state).sort(), Object.keys(status).sort());
  });

  it('has no way to open it with a secret any more', async () => {
    const token = await signIn('ps-anna');
    for (const route of ['unlock', 'access', 'auth']) {
      const res = await send(token, 'post', `/api/nuke/personal-dms/${route}`, { passphrase: 'a-phrase' });
      assert.equal(res.status, 404, route);
    }
  });

  it('counts a sign-in with the own or the opening password, and nothing else', async () => {
    const token = await signIn('ps-anna');
    assert.equal((await setUp(token, 10)).status, 200);
    const session = await login('ps-anna');

    await age('ps-anna');
    assert.equal((await login('ps-anna', 'not-a-Word-1')).status, 401);
    assert.equal(await shownAgain('ps-anna'), false);
    await signIn('ps-anna', DURESS);
    assert.equal((await send(token, 'get', STATUS)).status, 200);
    assert.equal((await send(token, 'get', '/api/auth/me')).status, 200);
    const refreshed = await send(null, 'post', '/api/auth/refresh', { refreshToken: refreshCookie(session) });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal(await countedAgain('ps-anna'), false);

    for (const password of [OWN_PASSWORD, OPENING]) {
      await age('ps-anna');
      await signIn('ps-anna', password);
      assert.equal(await countedAgain('ps-anna'), true, password);
    }
  });

  // Whoever forces a person to sign in must not be able to tell that it did not count.
  it('looks the same everywhere after a password that does not count, and runs out all the same', async () => {
    const own = await signIn('ps-chief');
    assert.equal((await setUp(own, 10)).status, 200);
    const since = async () => Number((await query('SELECT COALESCE(max(id), 0) AS id FROM audit_events')).rows[0].id);
    const seen = async (password) => {
      await age('ps-chief');
      await settleAuditWrites();
      const from = await since();
      const res = await login('ps-chief', password);
      const token = res.body.token;
      const beat = await send(token, 'post', '/api/nuke/personal-dms/heartbeat');
      const again = await setUp(token, 10, { current_password: password });
      const answers = [res, beat, again];
      for (const url of [STATUS, '/api/nuke/state', '/api/auth/me', '/api/alerts', '/api/audit/events?limit=1'])
        answers.push(await send(token, 'get', url));
      await settleAuditWrites();
      const { rows } = await query('SELECT event_type, message FROM audit_events WHERE id > $1 ORDER BY id', [from]);
      const told = JSON.stringify(answers.map(({ status, body }) => [status, body]))
        .replace(/"\d{4}-\d\d-\d\dT[^"]*"/g, 'time')
        .replace(/"(token|refreshToken|id|sid|timestamp|last_heartbeat_at|seconds_remaining)":("[^"]*"|[\d.]+)/g, '$1');
      return { told, log: rows.filter((r) => !r.event_type.startsWith('DURESS_')) };
    };
    const usual = await seen(OWN_PASSWORD);
    assert.equal(await countedAgain('ps-chief'), true);
    const forced = await seen(DURESS);
    assert.deepStrictEqual(forced, usual);
    assert.equal(await shownAgain('ps-chief'), true);
    assert.equal(await countedAgain('ps-chief'), false, 'neither the sign-in, nor the button, nor setting it again');

    // The time that counts is over, the one that is shown is not.
    await query(
      "UPDATE dead_man_switch SET counted_deadline_at = NOW() - INTERVAL '1 minute' WHERE user_id = 'ps-chief'"
    );
    await signIn('ps-chief');
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.ok(await row('ps-chief'), 'a sign-in with the own password makes both the same again');

    await signIn('ps-chief', DURESS);
    await query(
      "UPDATE dead_man_switch SET counted_deadline_at = NOW() - INTERVAL '1 minute' WHERE user_id = 'ps-chief'"
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    assert.equal((await query("SELECT 1 FROM users WHERE id = 'ps-chief'")).rowCount, 0);
    await person('ps-chief', 'admin');
  });

  describe('what is made with a password that does not count', () => {
    const NEW = 'another-Word-22';
    const counts = async (id, password) => {
      await age(id);
      await signIn(id, password);
      assert.equal(await shownAgain(id), true, 'the page shows the new date in any case');
      return countedAgain(id);
    };
    const passwords = (token, body) => send(token, 'post', '/api/auth/setup-passwords', body);
    const change = (token, id, body) => send(token, 'put', `/api/users/${id}`, body);
    async function forced(id) {
      await person(id, 'member');
      assert.equal((await setUp(await signIn(id), 10)).status, 200);
      return signIn(id, DURESS);
    }

    it('is an own password, however it is chosen', async () => {
      const a = await forced('ps-new-own');
      const changed = await change(a, 'ps-new-own', { password: NEW, current_password: DURESS });
      assert.equal(changed.status, 200, JSON.stringify(changed.body));
      assert.doesNotMatch(JSON.stringify(changed.body), /count|checks/);
      assert.equal(await counts('ps-new-own', NEW), false);
      // Nor does the next one, chosen with that one.
      const again = await signIn('ps-new-own', NEW);
      assert.equal((await change(again, 'ps-new-own', { password: OWN_PASSWORD, current_password: NEW })).status, 200);
      assert.equal(await counts('ps-new-own', OWN_PASSWORD), false);
      assert.equal(await counts('ps-new-own', OPENING), true, 'the opening password is the one from before');

      const b = await forced('ps-new-own-2');
      assert.equal((await passwords(b, { pwd_standard: NEW, current_password: DURESS })).status, 200);
      assert.equal(await counts('ps-new-own-2', NEW), false);
    });

    it('is an opening password', async () => {
      const token = await forced('ps-new-opening');
      assert.equal((await passwords(token, { pwd_root: NEW, current_password: DURESS })).status, 200);
      assert.equal(await counts('ps-new-opening', NEW), false);
      assert.equal(await counts('ps-new-opening', OWN_PASSWORD), true);
      const own = await signIn('ps-new-opening');
      assert.equal((await passwords(own, { pwd_root: OPENING, current_password: OWN_PASSWORD })).status, 200);
      assert.equal(await counts('ps-new-opening', OPENING), true, 'one chosen by the person counts again');
    });

    it('is the duress password that takes the place of the ordinary one', async () => {
      const a = await forced('ps-duress-gone');
      assert.equal((await passwords(a, { remove: ['pwd_stealth'], current_password: DURESS })).status, 200);
      assert.equal(await counts('ps-duress-gone', DURESS), false);
      const b = await forced('ps-duress-new');
      assert.equal((await passwords(b, { pwd_stealth: NEW, current_password: DURESS })).status, 200);
      assert.equal(await counts('ps-duress-new', DURESS), false);
    });

    it('counts again once somebody else gave a password and the person chose their own', async () => {
      const token = await forced('ps-free');
      assert.equal((await change(token, 'ps-free', { password: NEW, current_password: DURESS })).status, 200);
      await query("UPDATE users SET role = 'super-admin' WHERE id = 'ps-boss'");
      const boss = await signIn('ps-boss');
      const given = 'given-Word-333';
      const res = await change(boss, 'ps-free', { password: given, current_password: OWN_PASSWORD });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const own = await signIn('ps-free', given);
      assert.equal((await change(own, 'ps-free', { password: OWN_PASSWORD, current_password: given })).status, 200);
      assert.equal(await counts('ps-free', OWN_PASSWORD), true);
      await query("UPDATE users SET role = 'user' WHERE id = 'ps-boss'");
    });
  });

  it('gives the time that counts back too when the server was off or the account blocked', async () => {
    const token = await signIn('ps-anna');
    assert.equal((await setUp(token, 10)).status, 200);
    await age('ps-anna');
    await signIn('ps-anna', DURESS);
    const before = (await row('ps-anna')).counted_deadline_at;
    await query(
      `UPDATE dead_man_switch SET updated_at = NOW() - INTERVAL '2 days', counted_deadline_at = NOW() - INTERVAL '1 day',
              kept = ARRAY[NOW() - INTERVAL '2 days', last_heartbeat_at] WHERE user_id = 'ps-anna'`
    );
    await NukeEngine.checkExpiredDeadManSwitches();
    const left = (await row('ps-anna')).counted_deadline_at - Date.now();
    assert.ok(Math.abs(left - DAY * 1000) < 60_000, `${before} ${left}`);

    await query("UPDATE users SET status = 'suspended' WHERE id = 'ps-anna'");
    await query("UPDATE users SET status = 'active' WHERE id = 'ps-anna'");
    assert.equal(await countedAgain('ps-anna'), true);
  });

  it('counts a sign-in with a second factor once the code is given', async () => {
    const token = await signIn('ps-code');
    assert.equal((await setUp(token, 10)).status, 200);
    const secret = TotpService.generateSecret(20);
    await query("UPDATE users SET totp_enabled = TRUE, totp_secret = $1 WHERE id = 'ps-code'", [
      await CryptoShreddingService.sealForOrg('org-default', secret)
    ]);
    await age('ps-code');
    const finish = async (password) => {
      const first = await login('ps-code', password);
      assert.equal(first.body.mfa_required, true, JSON.stringify(first.body));
      assert.equal(await countedAgain('ps-code'), false, 'the password alone opens no session');
      // A code is good once: the next one is as good.
      await query("UPDATE users SET totp_last_used_step = NULL WHERE id = 'ps-code'");
      const res = await send(null, 'post', '/api/auth/mfa/verify', {
        mfa_token: first.body.mfa_token,
        code: TotpService.generateTotp(secret)
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.token;
    };
    const forced = await finish(DURESS);
    assert.equal(await countedAgain('ps-code'), false);
    const button = await send(forced, 'post', '/api/nuke/personal-dms/heartbeat');
    assert.equal(button.status, 200, JSON.stringify(button.body));
    assert.equal(await countedAgain('ps-code'), false, 'nor does the button of a session opened with it');
    await finish(OWN_PASSWORD);
    assert.equal(await countedAgain('ps-code'), true);
  });

  it('is turned off with the own password, also when there is none', async () => {
    const token = await signIn('ps-anna');
    const wrong = await send(token, 'post', OFF, { current_password: 'not-a-Word-1' });
    assert.deepStrictEqual([wrong.status, wrong.body.code], [400, 'own_password_wrong']);
    assert.ok(await row('ps-anna'));
    for (let i = 0; i < 2; i++) {
      assert.equal((await send(token, 'post', OFF, { current_password: OWN_PASSWORD })).status, 200);
    }
    assert.equal(await row('ps-anna'), undefined);
    assert.equal((await send(token, 'post', '/api/nuke/personal-dms/heartbeat')).status, 404);
    assert.deepStrictEqual(await lines('NUKE_PERSONAL_OFF'), [
      { actor_username: 'ps-anna', message: "Dead man's switch of ps-anna turned off" }
    ]);
  });

  describe('the reminder', () => {
    const turnOn = async (username) => {
      const ecdh = crypto.createECDH('prime256v1');
      const subscription = {
        endpoint: `https://updates.push.services.mozilla.com/wpush/v2/${username}`,
        keys: { p256dh: ecdh.generateKeys('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
      };
      const res = await send(await signIn(username), 'put', '/api/alerts/browser', {
        subscription,
        label: 'Firefox',
        language: 'it'
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const reminded = async (options) => {
      heard = [];
      await AlertService.sweep(options);
      return heard.filter(([, m]) => m.kind === 'confirm').map(([who]) => who);
    };
    const hoursLeft = (hours, days) =>
      query(
        `UPDATE dead_man_switch SET next_deadline_at = NOW() + $1 * INTERVAL '1 hour', heartbeat_interval_seconds = $2,
                updated_at = NOW() WHERE user_id = 'ps-boss'`,
        [hours, days * DAY]
      );
    const later = () => query("UPDATE alerts_told SET told_at = told_at - INTERVAL '2 hours'");

    before(async () => {
      await turnOn('ps-boss');
      await turnOn('ps-chief');
      assert.equal((await setUp(await signIn('ps-boss'), 40)).status, 200);
    });

    it('can be heard by whoever turned alerts on', async () => {
      const token = await signIn('ps-boss');
      assert.equal((await send(token, 'get', STATUS)).body.reminder_heard, true);
    });

    it('comes with a quarter of the time left, at most a week and at least a day before', async () => {
      for (const [days, hours] of [
        [40, 7 * 24],
        [8, 2 * 24],
        [2, 24]
      ]) {
        await query('DELETE FROM alerts_told');
        await hoursLeft(hours + 1, days);
        assert.deepStrictEqual(await reminded(), [], `${days} days, too early`);
        await hoursLeft(hours - 1, days);
        assert.deepStrictEqual(await reminded(), ['ps-boss'], `${days} days`);
      }
    });

    it('comes once before a deadline, also over a restart, and again before the next one', async () => {
      await query('DELETE FROM alerts_told');
      await hoursLeft(24, 40);
      assert.deepStrictEqual(await reminded(), ['ps-boss']);
      await later();
      assert.deepStrictEqual(await reminded(), []);
      // After a stop nothing has looked at the switch yet.
      await query("UPDATE dead_man_switch SET updated_at = NOW() - INTERVAL '1 hour' WHERE user_id = 'ps-boss'");
      assert.deepStrictEqual(await reminded({ settled: false }), []);
      await hoursLeft(24, 40);
      await later();
      assert.deepStrictEqual(await reminded(), []);

      await signIn('ps-boss');
      assert.deepStrictEqual(await reminded(), []);
      await later();
      await hoursLeft(23, 40);
      assert.deepStrictEqual(await reminded(), ['ps-boss']);
    });

    it('says nothing of what happens', () => {
      for (const [language, title] of [
        ['it', "Conferma dell'account richiesta"],
        ['en', 'Account confirmation required']
      ]) {
        const words = wordsOf({ kind: 'confirm', count: 1 }, language, 'UTC');
        assert.deepStrictEqual(words, {
          title,
          body: language === 'it' ? 'Apri NeroNet per confermare.' : 'Open NeroNet to confirm.'
        });
      }
    });
  });
});
