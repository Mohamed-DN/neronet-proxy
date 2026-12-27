// A group that is filled from NeroID (ADR 0089): in by a checked token only, out by a token or by asking, and closed after
// a day without an answer.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { startIdentityProvider } = require('./helpers/identityProvider');
const { refreshCookie } = require('./helpers/refreshCookie');
const { OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');

const BASE = '/api/shared-sign-in';
const MEMBER = 'nero_neronet_member';
const PHOTOS = 'nero_neronet_open_photos';
const NAS = '100.64.61.1';
const PHONE = '100.64.61.2';

describe('a group filled from NeroID', () => {
  let db;
  let app;
  let idp;
  let boss;
  let group;
  let ProviderGroups;
  let AclEngine;
  const query = async (...args) => (await db.pool.query(...args)).rows;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    idp = await startIdentityProvider();
    ProviderGroups = require('../services/ProviderGroups');
    AclEngine = require('../services/AclEngine');
    await query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('boss', 'boss', 'boss@home.test', $1, 'super-admin', 'org-default')`,
      [OWN_PASSWORD_HASH]
    );
    boss = await call('post', '/api/auth/login', null, { username: 'boss', password: OWN_PASSWORD });
    await connection();
    for (const [name, ip] of [
      ['nas', NAS],
      ['phone', PHONE]
    ]) {
      await query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, user_id)
         VALUES ($1, 'org-default', $1, $2, $3, $1, 'CLIENT_ORIGIN', TRUE, 'boss')`,
        [name, ip, `fd00:61::${ip.split('.').pop()}`]
      );
    }
  });
  after(async () => {
    await settleAuditWrites();
    await idp.close();
    await db.cleanup();
  });
  beforeEach(async () => {
    Object.assign(idp, { down: false, tamperStill: null, tamperRenewal: null, asked: [] });
    await query('DELETE FROM services');
    await query('DELETE FROM acl_rules');
    await query('DELETE FROM access_groups');
    await query('UPDATE organization_oidc_configs SET enabled = TRUE, groups_asked_at = NULL, groups_said_at = NULL');
    group = await newGroup('Photos');
  });

  const call = (method, path, token, body) => {
    const req = request(app)[method](path);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };
  const asBoss = async (method, path, body, status = 200) => {
    const res = await call(method, `/api${path}`, boss.body.token, body);
    assert.equal(res.status, status, JSON.stringify(res.body));
    return res.body;
  };
  const newGroup = async (name, members = []) => (await asBoss('post', '/groups', { name, members }, 201)).group.id;
  async function connection() {
    const { keys } = await asBoss('post', '/shared-sign-in/connection/look', { issuer_url: idp.issuer });
    const res = await call('put', `${BASE}/connection`, boss.body.token, {
      issuer_url: idp.issuer,
      client_id: idp.clientId,
      client_secret: idp.clientSecret,
      redirect_uri: 'http://localhost:8081/oidc/callback',
      keys: keys.map((k) => k.thumbprint),
      current_password: OWN_PASSWORD
    });
    assert.ok(res.status < 300, JSON.stringify(res.body));
  }
  const tie = (name = 'photos', { id = group, token = boss.body.token, password = OWN_PASSWORD } = {}) =>
    call('put', `${BASE}/groups/${id}`, token, { name, current_password: password });
  async function tied(name) {
    const res = await tie(name);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
  function person(...groups) {
    const sub = crypto.randomUUID();
    idp.people.set(sub, { groups: [MEMBER, ...groups], email: `${sub.slice(0, 8)}@people.test`, blocked: false });
    return sub;
  }
  async function signIn(sub, options) {
    const begun = await call('post', `${BASE}/start`, null, { is_new: true });
    const cookie = begun.headers['set-cookie'].find((c) => c.startsWith('neronet_oidc=')).split(';')[0];
    const res = await request(app)
      .post('/api/auth/oidc/callback')
      .set('Cookie', cookie)
      .send({ organization_id: 'org-default', ...idp.authorize(begun.body.authUrl, sub, options) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res;
  }
  const refresh = (session) => call('post', '/api/auth/refresh', null, { refreshToken: refreshCookie(session) });
  const shown = async (id = group) => (await asBoss('get', '/groups')).groups.find((g) => g.id === id);
  const inside = async () => (await shown()).members.length;
  const setKeys = (sub, ...groups) => (idp.people.get(sub).groups = [MEMBER, ...groups]);
  /** Everything said so far was said this long ago. */
  const later = (seconds = 10) =>
    query('UPDATE provider_group_people SET said_at = said_at - $1', [seconds]).then(() =>
      query('UPDATE organization_oidc_configs SET groups_said_at = groups_said_at - $1, groups_asked_at = NULL', [
        seconds
      ])
    );
  const silentFor = (hours) =>
    query(
      `UPDATE organization_oidc_configs SET groups_answered_at = NOW() - $1 * INTERVAL '1 hour', groups_asked_at = NULL`,
      [hours]
    );
  const version = async () => +(await query("SELECT epoch FROM mesh_epochs WHERE name = 'acl'"))[0].epoch;
  /** Gives the phone to this person, and the group a service on the NAS. */
  async function photosFor(session) {
    await query('UPDATE nodes SET person_user_id = $1 WHERE id = $2', [session.body.user.id, 'phone']);
    await asBoss(
      'post',
      '/services',
      {
        node_id: 'nas',
        name: 'Photos',
        kind: 'web',
        port: 2342,
        access: [{ subject: 'group', id: group, minutes: null }]
      },
      201
    );
  }
  const opens = async () =>
    (await AclEngine.compilePolicyFor('nas')).inbound_rules.find(
      (r) => r.allowed_peer_vip === PHONE && r.port_ranges.some((p) => p.start <= 2342 && p.end >= 2342)
    )?.action === 'ACCEPT';

  describe('is tied', () => {
    it('only by a platform administrator signed in here, with their password', async () => {
      assert.equal((await tie('photos', { password: 'wrong' })).status, 400);
      const session = await signIn(person());
      assert.equal((await tie('photos', { token: session.body.token })).status, 403);
      await query("UPDATE users SET role = 'super-admin' WHERE id = $1", [session.body.user.id]);
      const res = await tie('photos', { token: session.body.token });
      assert.ok(res.status >= 400, 'a session that came through NeroID must not change what NeroID may open');
      await query("UPDATE users SET role = 'user' WHERE id = $1", [session.body.user.id]);
      assert.equal((await shown()).provider, undefined);
    });

    it('to one name under the prefix, and that one only once', async () => {
      for (const bad of [
        '',
        'Photos',
        'a b',
        'home-photos',
        'home_photos',
        '7days',
        'x',
        'x'.repeat(32),
        '../admin',
        'photos@else.test',
        7
      ]) {
        assert.equal((await tie(bad)).status, 400, String(bad));
      }
      await tied();
      const { provider } = await shown();
      assert.deepEqual([provider.name, provider.state], ['photos', 'fine']);
      assert.equal(provider.full_name, `${PHOTOS}@${new URL(idp.issuer).hostname}`);
      assert.equal((await tie('other')).body.code, 'group_from_provider');
      const second = await newGroup('Second');
      assert.equal((await tie('photos', { id: second })).body.code, 'provider_group_taken');
    });

    it('when it is empty and in no rule that blocks, and stays out of those', async () => {
      const full = await newGroup('Full', [{ node_id: 'phone' }]);
      assert.equal((await tie('photos', { id: full })).body.code, 'group_not_empty');
      const block = (id) =>
        call('post', '/api/acl/rules', boss.body.token, {
          source_group_id: id,
          destination_ip: `${NAS}/32`,
          protocol: 'TCP',
          action: 'DROP'
        });
      const made = await block(group);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal((await tie()).body.code, 'provider_group_blocks');
      await query('DELETE FROM acl_rules');
      await tied();
      const refused = await block(group);
      assert.deepEqual([refused.status, refused.body.code], [409, 'provider_group_blocks']);
      const allow = await call('post', '/api/acl/rules', boss.body.token, {
        source_group_id: group,
        destination_ip: `${NAS}/32`,
        protocol: 'TCP',
        action: 'ACCEPT'
      });
      assert.equal(allow.status, 201, JSON.stringify(allow.body));
      const turned = await call('put', `/api/acl/rules/${allow.body.rule.id}`, boss.body.token, { action: 'DROP' });
      assert.deepEqual([turned.status, turned.body.code], [409, 'provider_group_blocks']);
    });

    it('takes nobody by hand, and is empty when it is let go', async () => {
      await tied();
      await signIn(person(PHOTOS));
      const add = await call('post', `/api/groups/${group}/members`, boss.body.token, {
        members: [{ user_id: 'boss' }]
      });
      assert.deepEqual([add.status, add.body.code], [409, 'group_from_provider']);
      const [member] = (await shown()).members;
      const out = await call('delete', `/api/groups/${group}/members/${member.id}`, boss.body.token);
      assert.deepEqual([out.status, out.body.code], [409, 'group_from_provider']);
      assert.equal((await tie(null)).status, 200);
      assert.deepEqual([await inside(), (await shown()).provider], [0, undefined]);
    });
  });

  describe('lets in', () => {
    it('whoever has the key at the sign-in, opens what the group opens, and gives no role', async () => {
      await tied();
      const session = await signIn(person(PHOTOS));
      await photosFor(session);
      assert.equal(await opens(), true);
      const [who] = await query(
        `SELECT u.role, m.role AS here FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.id = $1`,
        [session.body.user.id]
      );
      assert.deepEqual(who, { role: 'user', here: 'member' });
      await signIn(person());
      await signIn(person('nero_neronet_open_other', 'photos', `${PHOTOS}@elsewhere.test`));
      assert.equal(await inside(), 1);
    });

    it('at a renewal too, and takes out at the next one', async () => {
      await tied();
      const sub = person();
      let session = await signIn(sub);
      await photosFor(session);
      assert.equal(await opens(), false);
      const before = await version();
      setKeys(sub, PHOTOS);
      session = await refresh(session);
      assert.equal(session.status, 200, JSON.stringify(session.body));
      assert.equal(await opens(), true);
      assert.ok((await version()) > before, 'the nodes were not told');
      setKeys(sub);
      assert.equal((await refresh(session)).status, 200);
      assert.equal(await opens(), false);
    });

    it('nobody by a token made before the key was taken away', async () => {
      await tied();
      const sub = person(PHOTOS);
      const session = await signIn(sub);
      await later();
      setKeys(sub);
      await ProviderGroups.sweep();
      assert.equal(await inside(), 0);
      const now = Math.floor(Date.now() / 1000);
      setKeys(sub, PHOTOS);
      idp.tamperRenewal = { claims: { iat: now - 5 } };
      const old = await refresh(session);
      assert.equal(old.status, 200, JSON.stringify(old.body));
      assert.equal(await inside(), 0);
      await later();
      idp.tamperRenewal = null;
      assert.equal((await refresh(old)).status, 200);
      assert.equal(await inside(), 1);
    });
  });

  describe('is asked about', () => {
    it('takes out who lost the key, once for all servers, and an answer never lets in', async () => {
      await tied();
      const [stays, goes, never] = [person(PHOTOS), person(PHOTOS), person()];
      await photosFor(await signIn(goes));
      await signIn(stays);
      await signIn(never);
      await later();
      setKeys(goes);
      setKeys(never, PHOTOS);
      const before = await version();
      await Promise.all([ProviderGroups.ask(), ProviderGroups.ask(), ProviderGroups.ask()]);
      assert.equal(idp.asked.length, 1);
      assert.deepEqual(idp.asked[0].groups, [`${PHOTOS}@${new URL(idp.issuer).hostname}`]);
      assert.deepEqual([await inside(), await opens()], [1, false]);
      assert.ok((await version()) > before);
      await settleAuditWrites();
      const [last] = await query(
        "SELECT message FROM audit_events WHERE event_type = 'ACCESS_GROUP_MEMBER_REMOVED' ORDER BY created_at DESC LIMIT 1"
      );
      assert.match(last.message, /^NeroID took .* out of the group Photos$/);
    });

    it('changes nothing when there is no good answer', async () => {
      await tied();
      const sub = person(PHOTOS);
      await signIn(sub);
      await later();
      setKeys(sub);
      const now = Math.floor(Date.now() / 1000);
      const full = `${PHOTOS}@${new URL(idp.issuer).hostname}`;
      const answered = async () =>
        (await query('SELECT groups_answered_at AS at FROM organization_oidc_configs'))[0].at;
      const at = await answered();
      for (const wrong of [
        { down: true },
        { clientSecret: 'another' },
        { tamperStill: { at: now - 300 } },
        { tamperStill: { at: now + 300 } },
        { tamperStill: { at: null } },
        { tamperStill: { in: {} } },
        { tamperStill: { in: { [full]: 'nobody' } } },
        { tamperStill: { active: undefined } }
      ]) {
        const right = idp.clientSecret;
        Object.assign(idp, wrong);
        await query('UPDATE organization_oidc_configs SET groups_asked_at = NULL');
        await ProviderGroups.ask();
        Object.assign(idp, { down: false, tamperStill: null, clientSecret: right });
        assert.equal(await inside(), 1, JSON.stringify(wrong));
        assert.deepEqual(await answered(), at, JSON.stringify(wrong));
      }
    });

    it('does not take out by an answer older than the token', async () => {
      await tied();
      await signIn(person(PHOTOS));
      idp.tamperStill = {
        at: Math.floor(Date.now() / 1000) - 30,
        in: { [`${PHOTOS}@${new URL(idp.issuer).hostname}`]: [] }
      };
      await ProviderGroups.ask();
      assert.equal(await inside(), 1);
    });

    it('closes after a day of silence, tells after an hour, and opens at the next answer', async () => {
      await tied();
      await photosFor(await signIn(person(PHOTOS)));
      await ProviderGroups.sweep();
      const AlertService = require('../services/AlertService');
      const alerts = async () =>
        (await query(AlertService.OPEN, [true, AlertService.EXIT_ROLES])).filter((a) => a.kind === 'keys-silent')
          .length;
      assert.equal(await alerts(), 0);
      idp.down = true;
      await silentFor(2);
      await ProviderGroups.sweep();
      assert.deepEqual([await opens(), await alerts(), (await shown()).provider.state], [true, 1, 'silent']);
      await silentFor(25);
      let before = await version();
      await ProviderGroups.sweep();
      assert.deepEqual([await opens(), (await shown()).provider.state], [false, 'closed']);
      assert.ok((await version()) > before, 'the nodes were not told that it closed');
      idp.down = false;
      await later(0);
      before = await version();
      await ProviderGroups.sweep();
      assert.deepEqual([await opens(), await alerts(), (await shown()).provider.state], [true, 0, 'fine']);
      assert.ok((await version()) > before, 'the nodes were not told that it opened');
    });

    it('forgets what was written while the clock of the machine was ahead', async () => {
      await tied();
      const [stays, goes] = [person(PHOTOS), person(PHOTOS)];
      await photosFor(await signIn(goes));
      await signIn(stays);
      await ProviderGroups.sweep();
      assert.equal(await opens(), true);
      // It was tomorrow, here and at NeroID.
      await query('UPDATE provider_group_people SET said_at = said_at + 86400');
      await query(`UPDATE organization_oidc_configs SET groups_said_at = groups_said_at + 86400,
        groups_asked_at = groups_asked_at + INTERVAL '1 day', groups_answered_at = groups_answered_at + INTERVAL '1 day'`);
      idp.down = true;
      await ProviderGroups.settle();
      assert.deepEqual([await opens(), (await shown()).provider.state], [false, 'closed']);
      idp.down = false;
      setKeys(goes);
      await ProviderGroups.sweep();
      assert.deepEqual([await inside(), await opens(), (await shown()).provider.state], [1, false, 'fine']);
      // A new yes counts at once as well.
      await later();
      setKeys(goes, PHOTOS);
      await query('UPDATE organization_oidc_configs SET groups_said_at = groups_said_at + 86400');
      await query('UPDATE provider_group_people SET said_at = said_at + 86400 WHERE NOT inside');
      await signIn(goes);
      assert.equal(await inside(), 2);
    });

    it('keeps out by password too whoever is blocked there, until they sign in there again', async () => {
      const sub = person();
      const { id } = (await signIn(sub)).body.user;
      const refused = async () =>
        (await query('SELECT provider_refused_at AS at FROM users WHERE id = $1', [id]))[0].at;
      await ProviderGroups.ask();
      assert.equal(await refused(), null);
      idp.people.get(sub).blocked = true;
      await query("UPDATE provider_sign_ins SET confirmed_at = NOW() - INTERVAL '1 minute' WHERE user_id = $1", [id]);
      await later();
      await ProviderGroups.ask();
      assert.ok(await refused());
      idp.people.get(sub).blocked = false;
      await signIn(sub);
      assert.equal(await refused(), null);
    });
  });

  describe('is empty', () => {
    it('for whoever is disconnected or leaves', async () => {
      await tied();
      const [one, two] = [await signIn(person(PHOTOS)), await signIn(person(PHOTOS))];
      assert.equal(await inside(), 2);
      await query('UPDATE users SET oidc_sub = NULL, oidc_idp_id = NULL WHERE id = $1', [one.body.user.id]);
      assert.equal(await inside(), 1);
      await query('DELETE FROM memberships WHERE user_id = $1', [two.body.user.id]);
      assert.equal(await inside(), 0);
    });

    it('once the shared sign-in is turned off or removed, also when it is turned on again', async () => {
      await tied();
      await photosFor(await signIn(person(PHOTOS)));
      const before = await version();
      const enabled = (on) =>
        asBoss('patch', '/shared-sign-in/connection', { enabled: on, current_password: OWN_PASSWORD });
      await enabled(false);
      assert.deepEqual([await opens(), (await shown()).provider.state], [false, 'off']);
      assert.ok((await version()) > before);
      await enabled(true);
      assert.equal(await inside(), 0);
      await signIn(person(PHOTOS));
      assert.equal(await inside(), 1);
      await query('DELETE FROM organization_oidc_configs');
      assert.equal(await inside(), 0);
      await connection();
    });
  });
});
