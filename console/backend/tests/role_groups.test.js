// The two groups that follow the roles (ADR 0106): who is in them, what a change of a role opens, closes, says and refuses,
// also where nobody is at the page.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const Oidc = require('../services/OidcService');
const MemberStanding = require('../services/MemberStanding');
const StandInHeld = require('../services/StandInHeld');

const ORG = 'org-rg';
const at = (n) => `100.64.61.${n}`;
const NAS = at(1);
const BRUNO = at(2);
const PORT = 2342;

describe('groups that follow a role', () => {
  let db;
  let pool;
  let app;
  const as = {};

  async function person(name, role, platformRole = 'user') {
    const id = `usr-rg-${name}`;
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id, blocked_in_organization_id)
       VALUES ($1, $2, $1, 'x', $3, $4, NULL)`,
      [id, `rg-${name}`, platformRole, ORG]
    );
    if (role) await member(name, role);
    as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claimsOf(name, platformRole))}` };
  }
  const claimsOf = (name, role) => {
    const id = `usr-rg-${name}`;
    return { sub: id, id, username: `rg-${name}`, role, organization_id: ORG };
  };
  const member = (name, role) =>
    pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, organization_id) DO UPDATE SET role = $4`,
      [`mem-rg-${name}`, `usr-rg-${name}`, ORG, role]
    );
  const device = (name, n, who, compartment = null) =>
    pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, person_user_id,
                          user_id, compartment_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, $7, 'usr-rg-owner', $8)`,
      [`node-rg-${name}`, ORG, name, at(n), `fd00:61::${n}`, `RgKey-${name}`, who, compartment]
    );

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'ruoli', 'ruoli', 'open'), ('org-rg-2', 'rg2', 'rg2', 'open')`,
      [ORG]
    );
    await person('owner', 'owner');
    await person('bruno', 'member');
    await person('root', null, 'super-admin');
    await person('carla', null);
  });

  beforeEach(async () => {
    await settleAuditWrites();
    await pool.query("DELETE FROM audit_events WHERE event_type IN ('ACCESS_TESTS_FAILED', 'ROLE_NOT_GIVEN')");
    for (const table of [
      'services',
      'acl_policy_tests',
      'acl_rules',
      'access_groups',
      'nodes',
      'invitations',
      'compartments'
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = $1`, [ORG]);
    }
    await pool.query("UPDATE users SET status = 'active', blocked_in_organization_id = NULL WHERE id LIKE 'usr-rg-%'");
    await pool.query("DELETE FROM memberships WHERE user_id = 'usr-rg-carla'");
    await member('bruno', 'member');
    await device('nas', 1, null);
    await device('pc', 2, 'usr-rg-bruno');
  });

  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    if (db) await db.cleanup();
  });

  const call = (method, url, body, who = 'owner') => request(app)[method](`/api${url}`).set(as[who]).send(body);
  async function ok(promise, status = 200) {
    const res = await promise;
    assert.strictEqual(res.status, status, JSON.stringify(res.body));
    return res.body;
  }
  const groups = async () => (await ok(call('get', '/groups'))).groups;
  const following = async (role) => (await groups()).find((g) => g.follows === role);
  const inside = (group) => group.members.map((m) => m.name).sort();
  /** A service that this group opens, and its id. */
  const photos = async (follows, node = 'node-rg-nas') => {
    const { id } = await following(follows);
    const access = [{ subject: 'group', id, minutes: null }];
    const body = { node_id: node, name: 'Photos', kind: 'web', port: PORT, access };
    return (await ok(call('post', '/services', body), 201)).service.id;
  };
  const opensTo = async (source) =>
    (
      await AclEngine.simulatePacket({
        source_ip: source,
        destination_ip: NAS,
        protocol: 'TCP',
        port: PORT,
        defaultPolicy: 'open',
        organizationId: ORG
      })
    ).verdict === 'ACCEPT';
  const keep = (expect) =>
    AclPolicyGuard.createTest(
      ORG,
      { source_ip: BRUNO, destination_ip: NAS, protocol: 'TCP', port: PORT, expect },
      'usr-rg-owner',
      { sight: 'root' }
    );
  const setRole = (role, agreed, who) =>
    call('put', `/organizations/${ORG}/members/usr-rg-bruno`, { role, agreed }, who);
  /** Does it, agreeing to what it says. */
  async function agreeing(change, status = 200) {
    const first = await change();
    assert.deepStrictEqual([first.status, first.body.code], [409, 'access_changes'], JSON.stringify(first.body));
    await ok(change(first.body.access.mark), status);
    return first.body.access;
  }
  const roleOf = async (id) =>
    (await pool.query('SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2', [id, ORG])).rows[0]
      ?.role;
  async function told() {
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT message, target_id, metadata_json AS more FROM audit_events WHERE event_type IN ('ACCESS_TESTS_FAILED', 'ROLE_NOT_GIVEN') ORDER BY id"
    );
    return rows;
  }
  const epoch = async () => +(await pool.query("SELECT epoch FROM mesh_epochs WHERE name = 'acl'")).rows[0].epoch;

  it('are there for every organization, one of each, with exactly who has the role', async () => {
    await pool.query(
      `INSERT INTO access_groups (id, organization_id, name) VALUES ('agr-mine', $1, 'administrators')`,
      [ORG]
    );
    for (let i = 0; i < 2; i += 1) {
      const all = await groups();
      assert.deepStrictEqual(
        all
          .map((g) => g.follows)
          .filter(Boolean)
          .sort(),
        ['admins', 'users']
      );
      assert.strictEqual(new Set(all.map((g) => g.name.toLowerCase())).size, 3, 'no name twice');
    }
    assert.deepStrictEqual(inside(await following('admins')), ['rg-owner']);
    assert.deepStrictEqual(inside(await following('users')), ['rg-bruno', 'rg-owner']);
    for (const [role, runs] of [
      ['network_admin', false],
      ['auditor', false],
      ['admin', true],
      ['owner', true]
    ]) {
      await member('bruno', role);
      assert.strictEqual(inside(await following('admins')).includes('rg-bruno'), runs, role);
    }
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-rg-bruno'");
    assert.deepStrictEqual(inside(await following('users')), ['rg-owner'], 'an account that is off counts for nothing');
  });

  it('cannot be changed by hand, filled otherwise or stand in a rule that blocks', async () => {
    const { id } = await following('admins');
    const put = { members: [{ user_id: 'usr-rg-bruno' }] };
    for (const [method, url, body] of [
      ['put', `/groups/${id}`, { name: 'Mine' }],
      ['delete', `/groups/${id}`],
      ['post', `/groups/${id}/members`, put],
      ['post', `/groups/${id}/preview`, { add: put.members }]
    ]) {
      const res = await call(method, url, body);
      assert.deepStrictEqual([res.status, res.body.code], [409, 'group_follows_role'], `${method} ${url}`);
    }
    await assert.rejects(require('../services/ProviderGroups').tie(ORG, id, 'media'), { code: 'group_follows_role' });
    for (const end of ['source_group_id', 'destination_group_id']) {
      const res = await call('post', '/acl/rules', { [end]: id, action: 'DROP' });
      assert.deepStrictEqual([res.status, res.body.code], [409, 'role_group_blocks']);
    }
    // What a release before this one may put in does not count.
    await pool.query(
      `INSERT INTO access_group_members (id, group_id, user_id) VALUES ('agm-old', $1, 'usr-rg-bruno')`,
      [id]
    );
    assert.deepStrictEqual(inside(await following('admins')), ['rg-owner']);
  });

  it('open and close with the role, and the nodes hear of it', async () => {
    await photos('admins');
    assert.strictEqual(await opensTo(BRUNO), false);
    let before = await epoch();
    await agreeing((agreed) => setRole('admin', agreed));
    assert.strictEqual(await opensTo(BRUNO), true);
    assert.ok((await epoch()) > before);
    before = await epoch();
    await agreeing((agreed) => setRole('auditor', agreed));
    assert.strictEqual(await opensTo(BRUNO), false);
    assert.ok((await epoch()) > before);
  });

  it('name what a role opens before it does, and take a yes only to that', async () => {
    const service = await photos('admins');
    const { id } = await following('admins');
    const rule = { source_group_id: id, destination_cidr: `${NAS}/32`, protocol: 'TCP', port_start: 22, port_end: 22 };
    const made = (await ok(call('post', '/acl/rules', { ...rule, action: 'ACCEPT', description: 'SSH' }), 201)).rule;
    const first = (await setRole('admin')).body;
    assert.deepStrictEqual(first.access.opens, {
      services: [{ id: service, name: 'Photos' }],
      rules: [{ id: made.id, description: 'SSH', action: 'ACCEPT' }],
      unseen: false
    });
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'member');
    await ok(call('delete', `/acl/rules/${made.id}`));
    assert.strictEqual((await setRole('admin', first.access.mark)).status, 409, 'it is not what was shown any more');
    await agreeing((agreed) => setRole('admin', agreed));
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT metadata_json AS more FROM audit_events WHERE event_type = 'ORG_MEMBER_ROLE_CHANGE' ORDER BY id DESC LIMIT 1"
    );
    assert.deepStrictEqual(rows[0].more.opens, { services: [service], rules: [] });
    // Nothing to say, nothing to ask.
    await pool.query('DELETE FROM services WHERE organization_id = $1', [ORG]);
    await ok(setRole('member'));
  });

  it('say of something hidden only that there is something, and nothing of it in the log', async () => {
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-rg', $1, 'deep', 'deep', TRUE)`,
      [ORG]
    );
    await device('deep', 9, null, 'cmp-rg');
    const { id } = await following('admins');
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port) VALUES ('svc-deep', $1, 'node-rg-deep', 'Deep', 'web', 'TCP', 80)`,
      [ORG]
    );
    await pool.query(
      `INSERT INTO service_grants (id, service_id, subject, group_id, group_organization_id) VALUES ('sgr-deep', 'svc-deep', 'group', $1, $2)`,
      [id, ORG]
    );
    const access = await agreeing((agreed) => setRole('admin', agreed));
    assert.deepStrictEqual(access.opens, { services: [], rules: [], unseen: true });
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT metadata_json AS more FROM audit_events WHERE event_type = 'ORG_MEMBER_ROLE_CHANGE' ORDER BY id DESC LIMIT 1"
    );
    assert.strictEqual(rows[0].more?.opens, undefined);

    // Nobody at the page, and the only test that refuses it is about the hidden one: no word of a test.
    await member('bruno', 'member');
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-rg' WHERE id = 'node-rg-pc'");
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('tst-rg-deep', $1, $2, $3, 'TCP', 80, 'DROP')`,
      [ORG, BRUNO, at(9)]
    );
    const user = (await pool.query("SELECT * FROM users WHERE id = 'usr-rg-bruno'")).rows[0];
    const { change } = await Oidc.inTransaction((client) =>
      Oidc.applyRole(client, user, ORG, 'admin', { mayGive: true })
    );
    await Oidc.noteRoleChange(change);
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'member');
    const [one] = await told();
    assert.match(one.message, /rg-bruno did not get the role admin/);
    assert.doesNotMatch(JSON.stringify(one), /test/i);
  });

  it('let a policy test refuse what opens, and never what closes', async () => {
    await photos('admins');
    await keep('DROP');
    const refused = await setRole('admin');
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'policy_tests_failed']);
    assert.strictEqual(refused.body.failures.length, 1);
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'member');

    await pool.query('DELETE FROM acl_policy_tests');
    await member('bruno', 'admin');
    await keep('ACCEPT');
    await agreeing((agreed) => setRole('member', agreed));
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'member');
    const [one, ...others] = await told();
    assert.deepStrictEqual([one.target_id, one.more.tests.length, others.length], ['usr-rg-bruno', 1, 0]);

    for (const close of [
      () => call('delete', `/organizations/${ORG}/members/usr-rg-bruno`),
      () => call('post', `/organizations/${ORG}/members/usr-rg-bruno/block`),
      () => call('put', '/users/usr-rg-bruno', { status: 'suspended' }, 'root')
    ]) {
      await settleAuditWrites();
      await pool.query("DELETE FROM audit_events WHERE event_type IN ('ACCESS_TESTS_FAILED', 'ROLE_NOT_GIVEN')");
      await pool.query(
        "UPDATE users SET status = 'active', blocked_in_organization_id = NULL, removed_from_organization_id = NULL WHERE id = 'usr-rg-bruno'"
      );
      await member('bruno', 'admin');
      await pool.query(
        `UPDATE nodes SET admission_hold = NULL, is_quarantined = FALSE, quarantine_reason = NULL, is_healthy = TRUE,
                person_user_id = 'usr-rg-bruno', person_source = NULL WHERE id = 'node-rg-pc'`
      );
      assert.strictEqual(await opensTo(BRUNO), true);
      await ok(close());
      assert.strictEqual(await opensTo(BRUNO), false, String(close));
    }
  });

  it('tell of a test that fails because an account was deleted, with its name', async () => {
    // Somebody else installed the computer, so it stays and only the person goes.
    await person('fabio', 'admin');
    await pool.query("UPDATE nodes SET person_user_id = 'usr-rg-fabio' WHERE id = 'node-rg-nas'");
    await device('server', 7, null);
    await photos('admins', 'node-rg-server');
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('tst-rg-gone', $1, $2, $3, 'TCP', $4, 'ACCEPT')`,
      [ORG, NAS, at(7), PORT]
    );
    await ok(call('delete', '/users/usr-rg-fabio', undefined, 'root'));
    const [one, ...others] = await told();
    assert.match(one?.message ?? '', /standing of rg-fabio changed/);
    assert.deepStrictEqual([one.more.tests, others.length], [['tst-rg-gone'], 0]);
  });

  it('ask the same when somebody is added, comes back from a block or gets an account', async () => {
    await photos('users');
    const add = (agreed) => call('post', `/organizations/${ORG}/members`, { user_id: 'usr-rg-carla', agreed }, 'root');
    const access = await agreeing(add, 201);
    assert.strictEqual(access.opens.services.length, 1);

    const back = {
      unblock: (agreed) => call('post', `/organizations/${ORG}/members/usr-rg-bruno/unblock`, { agreed }),
      platform: (agreed) => call('put', '/users/usr-rg-bruno', { status: 'active', agreed }, 'root')
    };
    for (const [name, change] of Object.entries(back)) {
      await pool.query(
        "UPDATE users SET status = 'suspended', blocked_in_organization_id = $1 WHERE id = 'usr-rg-bruno'",
        [ORG]
      );
      await agreeing(change);
      const { rows } = await pool.query("SELECT status FROM users WHERE id = 'usr-rg-bruno'");
      assert.strictEqual(rows[0].status, 'active', name);
    }
    const make = (agreed) =>
      call(
        'post',
        '/users',
        { username: 'rg-dora', password: 'Correct-Horse-9-battery', organization_id: ORG, agreed },
        'root'
      );
    await agreeing(make, 201);

    await pool.query(
      "UPDATE users SET status = 'suspended', blocked_in_organization_id = $1 WHERE id = 'usr-rg-bruno'",
      [ORG]
    );
    await keep('DROP');
    for (const change of Object.values(back)) assert.strictEqual((await change()).body.code, 'policy_tests_failed');
  });

  it('hold nobody up for a test that failed before', async () => {
    await photos('admins');
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('tst-rg-old', $1, $2, $3, 'TCP', 9, 'DROP')`,
      [ORG, NAS, BRUNO]
    );
    await agreeing((agreed) => setRole('admin', agreed));
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'admin');
    await agreeing((agreed) => setRole('member', agreed));
    assert.deepStrictEqual(await told(), []);
  });

  it('say nothing of the tests of another organisation that refuse somebody back', async () => {
    const other = 'org-rg-2';
    await require('../services/AccessGroups').list(other, { sight: 'standard' });
    await pool.query("UPDATE organizations SET default_policy = 'deny' WHERE id = $1", [other]);
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-rg-far', 'usr-rg-bruno', $1, 'member')`,
      [other]
    );
    for (const [id, n, who] of [
      ['far-nas', 8, null],
      ['far-pc', 9, 'usr-rg-bruno']
    ]) {
      await device(id, n, who);
      await pool.query('UPDATE nodes SET organization_id = $1 WHERE id = $2', [other, `node-rg-${id}`]);
    }
    await pool.query(
      `INSERT INTO acl_rules (id, organization_id, action, source_group_id, source_cidr, destination_cidr, protocol, port_start, port_end, priority)
       SELECT 'rule-rg-far', organization_id, 'ACCEPT', id, '100.64.0.0/32', $2, 'TCP', 22, 22, 10
         FROM access_groups WHERE organization_id = $1 AND follows = 'users'`,
      [other, `${at(8)}/32`]
    );
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('tst-rg-far', $1, $2, $3, 'TCP', 22, 'DROP')`,
      [other, at(9), at(8)]
    );
    await pool.query(
      "UPDATE users SET status = 'suspended', blocked_in_organization_id = $1, blocked_by_role = 'owner' WHERE id = 'usr-rg-bruno'",
      [ORG]
    );
    const unblock = (who) => call('post', `/organizations/${ORG}/members/usr-rg-bruno/unblock`, {}, who);
    // Whoever belongs elsewhere too is for the platform to bring back.
    assert.strictEqual((await unblock()).body.code, 'belongs_elsewhere');
    // One step further in the same holds, should that ever change.
    const owner = { id: 'usr-rg-owner', role: 'user', sight: 'standard' };
    const back = Oidc.inTransaction((client) =>
      MemberStanding.backAgain(client, 'usr-rg-bruno', { orgId: ORG, actor: owner }, () =>
        client.query("UPDATE users SET status = 'active' WHERE id = 'usr-rg-bruno'")
      )
    );
    await assert.rejects(back, (err) => Array.isArray(err.failures) && err.failures.length === 0);
    assert.strictEqual((await unblock('root')).body.failures.length, 1);
    const { rows } = await pool.query("SELECT status FROM users WHERE id = 'usr-rg-bruno'");
    assert.strictEqual(rows[0].status, 'suspended');
    await pool.query("DELETE FROM memberships WHERE id = 'mem-rg-far'");
    await pool.query("UPDATE users SET status = 'active', blocked_in_organization_id = NULL WHERE id = 'usr-rg-bruno'");
  });

  it('say with an invitation what it will open, and bring in whoever comes without what a test refuses', async () => {
    await photos('admins');
    const invite = (role) => (agreed) => call('post', `/organizations/${ORG}/invitations`, { role, agreed });
    await ok(invite('member')(), 201);
    let token;
    const keeping = async (agreed) => {
      const res = await invite('admin')(agreed);
      token = res.body.token ?? token;
      return res;
    };
    assert.strictEqual((await agreeing(keeping, 201)).opens.services.length, 1);
    // Whatever device the new administrator had would reach it: here one that is theirs the moment the account is there.
    await pool.query(`CREATE FUNCTION rg_gives_the_pc() RETURNS TRIGGER AS $$ BEGIN
        UPDATE nodes SET person_user_id = NEW.id WHERE id = 'node-rg-pc'; RETURN NULL; END; $$ LANGUAGE plpgsql`);
    await pool.query(
      `CREATE TRIGGER rg_gives AFTER INSERT ON users FOR EACH ROW WHEN (NEW.username LIKE 'rg-eva%') EXECUTE FUNCTION rg_gives_the_pc()`
    );
    await keep('DROP');
    const accept = (username) =>
      request(app).post('/api/invitations/accept').send({ username, password: 'Correct-Horse-9-battery', token });
    await ok(accept('rg-eva'), 201);
    const { rows } = await pool.query("SELECT id FROM users WHERE username = 'rg-eva'");
    assert.strictEqual(await roleOf(rows[0].id), 'member');
    const [one] = await told();
    assert.match(one.message, /rg-eva did not get the role admin/);

    // Where even a member would get what a test keeps shut, nobody comes in, and the invitation is not spent.
    await pool.query('DELETE FROM services WHERE organization_id = $1', [ORG]);
    await pool.query('DELETE FROM acl_policy_tests');
    await pool.query("UPDATE nodes SET person_user_id = NULL WHERE id = 'node-rg-pc'");
    await photos('users');
    await agreeing(keeping, 201);
    await keep('DROP');
    assert.strictEqual((await accept('rg-eva2')).status, 409);
    assert.strictEqual((await pool.query("SELECT 1 FROM users WHERE username = 'rg-eva2'")).rowCount, 0);
    await pool.query('DELETE FROM acl_policy_tests');
    await ok(accept('rg-eva2'), 201);
    await pool.query('DROP TRIGGER rg_gives ON users');
  });

  it('keep the lower role at a shared sign-in that a test refuses, tell it once, and let every other one through', async () => {
    await photos('admins');
    await keep('DROP');
    const user = (await pool.query("SELECT * FROM users WHERE id = 'usr-rg-bruno'")).rows[0];
    const config = { organization_id: ORG, id: 'none' };
    const arrive = async (role) => {
      const done = await Oidc.givingRole(
        config,
        'sub',
        role,
        (mayGive) => Oidc.inTransaction((client) => Oidc.applyRole(client, user, ORG, role, { mayGive })),
        user.id
      );
      await Oidc.noteRoleChange(done.change);
      return done.role;
    };
    assert.strictEqual(await arrive('admin'), 'member');
    assert.strictEqual(await arrive('admin'), 'member');
    assert.strictEqual((await told()).length, 1);
    assert.strictEqual(await arrive('auditor'), 'auditor');
    await pool.query('DELETE FROM acl_policy_tests');
    // Without the policy lock nothing is given.
    const unlocked = await Oidc.inTransaction((client) => Oidc.applyRole(client, user, ORG, 'admin'));
    assert.strictEqual(unlocked.role, 'auditor');
    assert.strictEqual(await arrive('admin'), 'admin');
    assert.strictEqual(await arrive('member'), 'member');
  });

  it('give nothing back from survival mode that a test refuses', async () => {
    await photos('admins');
    await keep('DROP');
    await pool.query(
      `INSERT INTO stand_in_entries (number, n, kind, subject, closed_at) VALUES (1, 1, 'person', 'usr-rg-bruno', NOW()) ON CONFLICT DO NOTHING`
    );
    const { rows } = await pool.query(
      `INSERT INTO stand_in_held (number, n, kind, target_id, organization_id, name, before, stopped)
       VALUES (1, 1, 'role', 'mem-rg-bruno', $1, 'rg-bruno', '{"role":"admin"}', TRUE) RETURNING id`,
      [ORG]
    );
    const root = { id: 'usr-rg-root', username: 'rg-root', role: 'super-admin' };
    await assert.rejects(StandInHeld.decide(rows[0].id, 'yes', root), /policy_tests_failed/);
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'member');
    await pool.query('DELETE FROM acl_policy_tests');
    await StandInHeld.decide(rows[0].id, 'yes', root);
    assert.strictEqual(await roleOf('usr-rg-bruno'), 'admin');
  });

  it('end the wait of whoever the new role lets in', async () => {
    // The sessions of before ended with a block.
    as.bruno = { Authorization: `Bearer ${await issueConsoleTestToken(claimsOf('bruno', 'user'))}` };
    const id = await photos('admins');
    await ok(call('put', `/services/${id}`, { requestable: true }));
    await ok(call('post', `/services/${id}/requests`, { minutes: 60, reason: '' }, 'bruno'), 201);
    await agreeing((agreed) => setRole('admin', agreed));
    const { rows } = await pool.query('SELECT status FROM service_requests WHERE service_id = $1', [id]);
    assert.deepStrictEqual(rows, [{ status: 'approved' }]);
  });
});

describe('several accesses at once', () => {
  let db;
  let pool;
  let app;
  let headers;
  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ('org-many', 'many', 'many', 'open')`
    );
    for (const [name, role] of [
      ['admin', 'admin'],
      ['anna', 'member'],
      ['bruno', 'member']
    ]) {
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', $2, 'org-many')`,
        [`many-${name}`, role === 'admin' ? 'admin' : 'user']
      );
      await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $1, 'org-many', $2)`, [
        `many-${name}`,
        role
      ]);
    }
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-many', 'org-many', 'deep', 'deep', TRUE)`
    );
    for (const [name, n, compartment] of [
      ['nas', 1, null],
      ['deep', 2, 'cmp-many']
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, compartment_id, user_id)
         VALUES ($1, 'org-many', $2, $3, $4, $1, 'CLIENT_ORIGIN', TRUE, $5, 'many-admin')`,
        [`many-${name}`, name, at(100 + n), `fd00:61::1${n}`, compartment]
      );
    }
    const claims = {
      sub: 'many-admin',
      id: 'many-admin',
      username: 'many-admin',
      role: 'admin',
      organization_id: 'org-many'
    };
    headers = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('lets in all of them or nobody, and says which one is wrong', async () => {
    const made = await request(app)
      .post('/api/services')
      .set(headers)
      .send({ node_id: 'many-nas', name: 'Photos', kind: 'web', port: PORT, access: [] });
    const give = (access) =>
      request(app).post(`/api/services/${made.body.service.id}/access`).set(headers).send({ access });
    const to = (subject, id, more) => ({ subject, id, minutes: null, ...more });
    const [anna, bruno] = [to('user', 'many-anna'), to('user', 'many-bruno')];
    const answers = { answers: 'orq-x' };
    for (const [list, code, place] of [
      [[anna, bruno, { ...anna, minutes: 60 }], 'twice_in_the_list', 2],
      [
        [
          { ...anna, ...answers },
          { ...bruno, ...answers }
        ],
        'twice_in_the_list',
        1
      ],
      [[to('everyone'), to('everyone')], 'twice_in_the_list', 1],
      [[anna, to('user', 'many-nobody')], 'no_such_person', 1],
      [[anna, to('group', 'many-none')], 'no_such_group', 1],
      [[anna, to('device', 'many-none')], 'no_such_device', 1],
      [[anna, to('device', 'many-deep')], 'no_such_device', 1]
    ]) {
      const res = await give(list);
      assert.deepStrictEqual([res.body.code, res.body.at], [code, place], JSON.stringify(res.body));
    }
    assert.strictEqual((await pool.query('SELECT 1 FROM service_grants')).rowCount, 0);
    const done = await give([anna, bruno]);
    assert.deepStrictEqual([done.status, done.body.access.length], [201, 2]);
  });
});
