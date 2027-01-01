// Groups of people and devices (ADR 0082): what they come to in services and rules, every way into and out of them, and
// that nothing which reads rules can take a group for a range.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken, openHidden } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AccessGroups = require('../services/AccessGroups');
const ServiceAccess = require('../services/ServiceAccess');

const ORG = 'org-grp';
const OTHER = 'org-grp-other';
const at = (n) => `100.64.60.${n}`;
const NAS = at(1);
const PHONE = at(2);
const PC = at(3);
const TV = at(4);

describe('groups of people and devices', () => {
  let db;
  let pool;
  let app;
  const as = {};

  async function device(name, n, { person = null, added = 'usr-grp-admin', org = ORG, compartment = null } = {}) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, person_user_id,
                          user_id, compartment_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, $7, $8, $9)`,
      [`node-${name}`, org, name, at(n), `fd00:60::${n}`, `GrpKey-${name}`, person, added, compartment]
    );
    return `node-${name}`;
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [id, slug] of [
      [ORG, 'gruppi'],
      [OTHER, 'gruppi-altrove']
    ]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $2, $2, 'open')`, [
        id,
        slug
      ]);
    }
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['bruno', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-grp-${name}`;
      const platformRole = role === 'admin' ? 'admin' : 'user';
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', $3, $4)`,
        [id, `grp-${name}`, platformRole, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        org,
        role
      ]);
      const claims = { sub: id, id, username: `grp-${name}`, role: platformRole, organization_id: org };
      as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
      if (name === 'admin') {
        as.root = { Authorization: `Bearer ${await issueConsoleTestToken({ ...claims, compartment_access: 'root' })}` };
      }
    }
  });

  beforeEach(async () => {
    for (const table of ['services', 'acl_policy_tests', 'acl_rules', 'access_groups', 'nodes', 'compartments']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [[ORG, OTHER]]);
    }
    await pool.query('DELETE FROM app_sessions WHERE organization_id = $1', [ORG]);
    await pool.query("UPDATE users SET status = 'active' WHERE id LIKE 'usr-grp-%'");
    await pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-usr-grp-anna', 'usr-grp-anna', $1, 'member')
       ON CONFLICT DO NOTHING`,
      [ORG]
    );
    await device('nas', 1);
    await device('phone', 2, { person: 'usr-grp-anna' });
    await device('pc', 3, { person: 'usr-grp-bruno' });
    await device('tv', 4);
  });

  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    if (db) await db.cleanup();
  });

  const call = (method, url, body, who = 'admin') => request(app)[method](`/api${url}`).set(as[who]).send(body);
  async function ok(promise, status = 201) {
    const res = await promise;
    assert.strictEqual(res.status, status, JSON.stringify(res.body));
    return res.body;
  }
  const anna = { user_id: 'usr-grp-anna' };
  const bruno = { user_id: 'usr-grp-bruno' };
  const tv = { node_id: 'node-tv' };
  const group = async (name, ...members) => (await ok(call('post', '/groups', { name, members }))).group.id;
  // Without the two that follow the roles (role_groups.test.js).
  const groups = async (who = 'admin') =>
    (await ok(call('get', '/groups', undefined, who), 200)).groups.filter((g) => !g.follows);
  const rule = async (body) => (await ok(call('post', '/acl/rules', body))).rule;
  const service = async (access) =>
    (await ok(call('post', '/services', { node_id: 'node-nas', name: 'Photos', kind: 'web', port: 2342, access })))
      .service.id;
  const let_in = (id, minutes = null) => ({ subject: 'group', id, minutes });

  /** The first word the policies of both ends have about a port; they must agree. */
  async function reaches(from, to, port = 2342) {
    const word = async (self, peer, side) => {
      const { rows } = await pool.query('SELECT id FROM nodes WHERE overlay_ipv4 = $1', [self]);
      const hit = (await AclEngine.compilePolicyFor(rows[0].id))[side].find(
        (r) =>
          r.allowed_peer_vip === peer &&
          ['ALL', 'TCP'].includes(r.protocol) &&
          r.port_ranges.some((p) => port >= p.start && port <= p.end)
      );
      return hit ? hit.action === 'ACCEPT' : false;
    };
    const [out, into] = [await word(from, to, 'outbound_rules'), await word(to, from, 'inbound_rules')];
    assert.strictEqual(out, into, 'the two ends disagree');
    const { verdict } = await AclEngine.simulatePacket({
      source_ip: from,
      destination_ip: to,
      protocol: 'TCP',
      port,
      defaultPolicy: 'open',
      organizationId: ORG
    });
    assert.strictEqual(verdict === 'ACCEPT', out, 'the simulator disagrees with the nodes');
    return out;
  }
  const signIn = (id, user, node) =>
    pool.query(
      `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id, platform,
                                 device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at,
                                 auth_epoch, absolute_expires_at)
       SELECT $1, u.id, $3, md5($1) || md5($1), md5($1) || md5($1), $4, 'linux', $1, ARRAY['app:self'], $1 || 'a', NOW() + INTERVAL '1 hour', $1 || 'r',
              NOW() + INTERVAL '1 day', u.console_auth_epoch, NOW() + INTERVAL '30 days' FROM users u WHERE u.id = $2`,
      [id, user, ORG, node]
    );
  const versions = async () =>
    Object.fromEntries((await pool.query('SELECT name, epoch FROM mesh_epochs')).rows.map((r) => [r.name, +r.epoch]));

  describe('in a service', () => {
    it('lets in the devices of its people and its devices, and nobody else', async () => {
      const family = await group('Family', anna, tv);
      await service([let_in(family)]);
      assert.deepStrictEqual(
        [await reaches(PHONE, NAS), await reaches(TV, NAS), await reaches(PC, NAS)],
        [true, true, false]
      );
      // Another port of the same device stays as open as the network is.
      assert.strictEqual(await reaches(PC, NAS, 22), true);

      await ok(call('post', `/groups/${family}/members`, { members: [bruno] }));
      assert.strictEqual(await reaches(PC, NAS), true);
      const member = (await groups())[0].members.find((m) => m.user_id === anna.user_id);
      await ok(call('delete', `/groups/${family}/members/${member.id}`), 200);
      assert.strictEqual(await reaches(PHONE, NAS), false);
    });

    it('opens nothing when it is empty', async () => {
      await service([let_in(await group('Nobody'))]);
      assert.strictEqual(await reaches(PHONE, NAS), false);
    });

    it('is on the page of each person in it, and says who still gets in when the name is taken out', async () => {
      const family = await group('Family', anna);
      const id = await service([let_in(family), { subject: 'user', id: anna.user_id, minutes: 60 }]);
      const mine = (await ok(call('get', '/services/mine', undefined, 'anna'), 200)).services;
      // The entry without an end holds longer than the one with it.
      assert.deepStrictEqual(
        mine.map((s) => [s.id, s.granted, s.available, s.expires_at]),
        [[id, true, true, null]]
      );
      assert.deepStrictEqual((await ok(call('get', '/services/mine', undefined, 'bruno'), 200)).services, []);

      const [listed] = (await ok(call('get', '/services'), 200)).services;
      const own = listed.access.find((a) => a.subject === 'user');
      const shared = listed.access.find((a) => a.subject === 'group');
      assert.deepStrictEqual([shared.group_id, shared.group_name, shared.devices_open], [family, 'Family', 1]);
      const gone = await ok(call('delete', `/services/${id}/access/${own.id}`), 200);
      assert.deepStrictEqual(gone.still_in, [{ id: family, name: 'Family' }]);
      assert.strictEqual(await reaches(PHONE, NAS), true);
      const last = await ok(call('delete', `/services/${id}/access/${shared.id}`), 200);
      assert.strictEqual(last.still_in, undefined);
      assert.strictEqual(await reaches(PHONE, NAS), false);
    });

    it('ends at its time', async () => {
      await service([let_in(await group('Family', anna), 60)]);
      await pool.query("UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second'");
      assert.strictEqual(await ServiceAccess.endExpired(), 1);
      assert.strictEqual(await reaches(PHONE, NAS), false);
    });

    it('stays out of the lists of file servers with spaces', async () => {
      const family = await group('Family', anna);
      const id = await service([]);
      const provider = () =>
        pool.query(
          `INSERT INTO space_providers (id, organization_id, name, host, max_gib, service_id, token_hash)
           VALUES ('spp-grp', $1, 'Files', 'files', 10, $2, 'x')`,
          [ORG, id]
        );
      await provider();
      const res = await call('post', `/services/${id}/access`, let_in(family));
      assert.deepStrictEqual([res.status, res.body.code], [409, 'group_with_spaces']);
      assert.strictEqual(await reaches(PHONE, NAS), false);
      await pool.query("DELETE FROM space_providers WHERE id = 'spp-grp'");
      await ok(call('post', `/services/${id}/access`, let_in(family)));
      await provider();
      await assert.rejects(AccessGroups.refuseWithSpaces(pool, id), { code: 'group_with_spaces' });
    });
  });

  describe('in a rule', () => {
    it('lets in as either end, and an empty one still closes the open default', async () => {
      const homes = await group('Computers', { node_id: 'node-nas' });
      const family = await group('Family', anna);
      const made = await rule({ source_group_id: family, destination_group_id: homes, action: 'ACCEPT' });
      assert.deepStrictEqual(made.source_group, { id: family, name: 'Family' });
      assert.strictEqual('source_cidr' in made, false);
      assert.deepStrictEqual(
        [await reaches(PHONE, NAS), await reaches(PC, NAS), await reaches(NAS, PHONE), await reaches(PC, TV)],
        [true, false, false, false]
      );
      const member = (await groups()).find((g) => g.id === family).members[0];
      await ok(call('delete', `/groups/${family}/members/${member.id}`), 200);
      assert.deepStrictEqual([await reaches(PHONE, NAS), await reaches(PC, TV)], [false, false]);
    });

    it('changes between range and group and between allowing and blocking', async () => {
      const family = await group('Family', anna);
      const { id } = await rule({ source_cidr: `${PC}/32`, destination_cidr: `${NAS}/32`, action: 'DROP' });
      const put = (body, status = 200) => ok(call('put', `/acl/rules/${id}`, body), status);
      const stored = async () =>
        (await pool.query('SELECT source_cidr, source_group_id FROM acl_rules WHERE id = $1', [id])).rows[0];

      await put({ source_group_id: family });
      assert.deepStrictEqual(await stored(), { source_cidr: '0.0.0.0/0', source_group_id: family });
      assert.deepStrictEqual([await reaches(PHONE, NAS), await reaches(PC, NAS)], [false, true]);
      await put({ enabled: false });
      await put({ enabled: true, description: 'kept' });
      await put({ action: 'ACCEPT' });
      assert.deepStrictEqual(await stored(), { source_cidr: '100.64.0.0/32', source_group_id: family });
      assert.deepStrictEqual([await reaches(PHONE, NAS), await reaches(PC, NAS)], [true, false]);
      await put({ source_group_id: null }, 400);
      await put({ source_group_id: family, source_cidr: `${PC}/32` }, 400);
      await put({ source_cidr: `${PC}/32` });
      assert.deepStrictEqual(await stored(), { source_cidr: `${PC}/32`, source_group_id: null });
      assert.strictEqual(await reaches(PC, NAS), true);
    });

    it('refuses a group of another organisation, an unknown one, and one in a rule for all of them', async () => {
      const theirs = (await ok(call('post', '/groups', { name: 'Theirs' }, 'stranger'))).group.id;
      for (const source_group_id of [theirs, 'agr-none']) {
        for (const enabled of [true, false]) {
          const res = await call('post', '/acl/rules', { source_group_id, action: 'DROP', enabled });
          assert.strictEqual(res.status, 400, JSON.stringify(res.body));
        }
      }
      const family = await group('Family', anna);
      await assert.rejects(AclEngine.createRule({ source_group_id: family }), { status: 400 });
      const id = await service([]);
      assert.strictEqual((await call('post', `/services/${id}/access`, let_in(theirs))).status, 404);

      // And no writer that forgets to ask can mix two organisations.
      await assert.rejects(
        pool.query(
          `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, port_start, port_end, action, organization_id, source_group_id)
           VALUES ('acl-x', 1, '0.0.0.0/0', '0.0.0.0/0', 'ALL', 0, 65535, 'DROP', $1, $2)`,
          [ORG, theirs]
        ),
        { code: '23503' }
      );
      for (const org of [ORG, OTHER]) {
        await assert.rejects(
          pool.query(
            `INSERT INTO service_grants (id, service_id, subject, group_id, group_organization_id) VALUES ('sgr-x', $1, 'group', $2, $3)`,
            [id, theirs, org]
          ),
          { code: '23503' }
        );
      }
    });

    it('keeps out every device that may be a person’s, whatever that person does', async () => {
      await rule({ source_group_id: await group('Kept out', anna), destination_cidr: `${NAS}/32`, action: 'DROP' });
      await device('annas-tablet', 5, { person: 'usr-grp-anna', added: 'usr-grp-anna' });
      const tablet = at(5);
      const out = async (what) => assert.strictEqual(await reaches(tablet, NAS), false, what);
      const session = (id, user) => signIn(id, user, 'node-annas-tablet');
      await out('hers');
      await pool.query("UPDATE nodes SET person_user_id = NULL WHERE id = 'node-annas-tablet'");
      await out('she says that others use it too');
      await pool.query("UPDATE nodes SET user_id = 'usr-grp-admin' WHERE id = 'node-annas-tablet'");
      assert.strictEqual(await reaches(tablet, NAS), true, 'nothing ties it to her');
      await session('grp-s1', 'usr-grp-anna');
      await out('she signed in');
      await pool.query("UPDATE app_sessions SET revoked_at = NOW() WHERE id = 'grp-s1'");
      await out('she signed out');
      await session('grp-s2', 'usr-grp-bruno');
      await out('a second person signed in');
      await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-grp-anna'");
      await out('her account is blocked');
      assert.strictEqual(await reaches(PHONE, NAS), false, 'also the one she is named on');
    });

    it('lets in only what is surely a person’s', async () => {
      const family = await group('Family', anna);
      await rule({ source_group_id: family, destination_cidr: `${NAS}/32`, action: 'ACCEPT' });
      assert.strictEqual(await reaches(PHONE, NAS), true);
      await device('shared', 5, { added: 'usr-grp-anna' });
      assert.strictEqual(await reaches(at(5), NAS), false, 'she only added it');
      await pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-grp-anna'");
      assert.strictEqual(await reaches(PHONE, NAS), false);
    });

    it('is the same as its addresses, byte for byte', async () => {
      await pool.query('DELETE FROM nodes WHERE organization_id = $1', [ORG]);
      for (let n = 64; n < 80; n++) {
        await device(`d${n}`, n, { person: n % 3 === 0 ? 'usr-grp-anna' : null });
      }
      const policies = async () => {
        const out = [];
        for (let n = 64; n < 80; n++) {
          const { epoch, ...policy } = await AclEngine.compilePolicyFor(`node-d${n}`);
          out.push(policy);
        }
        return JSON.stringify(out);
      };
      let seed = 82;
      const random = (max) => (seed = (seed * 48271) % 2147483647) % max;
      for (let round = 0; round < 12; round++) {
        await pool.query('DELETE FROM acl_rules WHERE organization_id = $1', [ORG]);
        await pool.query('DELETE FROM access_groups WHERE organization_id = $1', [ORG]);
        // Whole ranges, so that one rule stands on both sides: 1, 2, 4 or 8 devices beside each other.
        const pick = async (name) => {
          const size = 2 ** random(4);
          const first = 64 + size * random(16 / size);
          const members = Array.from({ length: size }, (_, i) => ({ node_id: `node-d${first + i}` }));
          return { id: await group(name, ...members), cidr: `${at(first)}/${32 - Math.log2(size)}` };
        };
        const wanted = [];
        for (let i = 0; i < 3; i++) {
          const [from, to] = [await pick(`from ${i}`), await pick(`to ${i}`)];
          const shape = {
            id: `acl-same-${i}`,
            priority: 10 + i,
            action: random(2) ? 'ACCEPT' : 'DROP',
            port_start: 80
          };
          wanted.push({ from, to, shape });
        }
        const [{ from: rest }] = wanted;
        for (const { from, to, shape } of wanted) {
          await rule({ ...shape, source_group_id: from.id, destination_group_id: to.id });
        }
        assert.ok(rest.id);
        const withGroups = await policies();
        await pool.query('DELETE FROM acl_rules WHERE organization_id = $1', [ORG]);
        for (const { from, to, shape } of wanted) {
          await rule({ ...shape, source_cidr: from.cidr, destination_cidr: to.cidr });
        }
        assert.strictEqual(withGroups, await policies(), `round ${round}`);
      }
    });
  });

  describe('moves the version of the rules', () => {
    const ways = {
      'a person is put in': (id) => call('post', `/groups/${id}/members`, { members: [bruno] }),
      'a member is taken out': () => pool.query("DELETE FROM access_group_members WHERE user_id = 'usr-grp-anna'"),
      'a member leaves the organisation': () => pool.query("DELETE FROM memberships WHERE user_id = 'usr-grp-anna'"),
      'a member is blocked': () => pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-grp-anna'"),
      'a device changes hands': () =>
        pool.query("UPDATE nodes SET person_user_id = 'usr-grp-bruno' WHERE id = 'node-phone'"),
      'a device was added by somebody else': () =>
        pool.query("UPDATE nodes SET user_id = 'usr-grp-anna' WHERE id = 'node-nas'"),
      'a device gets another address': () =>
        pool.query("UPDATE nodes SET overlay_ipv4 = '100.64.60.77' WHERE id = 'node-tv'"),
      'a device waits for a yes': () => pool.query("UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-tv'"),
      'a device is deleted': () => pool.query("DELETE FROM nodes WHERE id = 'node-tv'"),
      'a device is new': () => device('new', 9, { person: 'usr-grp-anna' }),
      'a device goes to another organisation': () =>
        pool.query("UPDATE nodes SET organization_id = $1 WHERE id = 'node-tv'", [OTHER]),
      'somebody signs in on a device': () => signIn('grp-v', 'usr-grp-anna', 'node-nas'),
      'a device moves to another sub-network': async () => {
        await pool.query(
          `INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-grp', $1, 'Guests', 'guests')`,
          [ORG]
        );
        await pool.query("UPDATE nodes SET compartment_id = 'cmp-grp' WHERE id = 'node-tv'");
      }
    };
    for (const [name, happen] of Object.entries(ways)) {
      it(`when ${name}`, async () => {
        const id = await group('Family', anna, tv);
        const was = await versions();
        await happen(id);
        const now = await versions();
        assert.ok(now.acl > was.acl && now.netmap > was.netmap, JSON.stringify([was, now]));
      });
    }

    it('when a session ends, by the sweep or by hand', async () => {
      await group('Family', anna);
      await ways['somebody signs in on a device']();
      const was = await versions();
      await pool.query("UPDATE app_sessions SET revoked_at = NOW() WHERE id = 'grp-v'");
      const now = await versions();
      assert.ok(now.acl > was.acl && now.netmap > was.netmap);
    });

    it("when an administrator makes a device nobody's and gives it back, once each", async () => {
      await group('Family', anna);
      await ways['somebody signs in on a device']();
      for (const source of ["'assigned'", 'NULL']) {
        const was = await versions();
        const say = () => pool.query(`UPDATE nodes SET person_source = ${source} WHERE id = 'node-nas'`);
        await say();
        const now = await versions();
        assert.ok(now.acl > was.acl && now.netmap > was.netmap, source);
        await say();
        assert.deepStrictEqual(await versions(), now);
      }
    });

    it('and not when somebody without groups adds a device', async () => {
      const was = await versions();
      await device('alone', 9);
      assert.strictEqual((await versions()).acl, was.acl);
    });

    it('forgets who left, so that coming back does not open anything', async () => {
      const id = await group('Family', anna, tv);
      await pool.query("DELETE FROM memberships WHERE user_id = 'usr-grp-anna'");
      await pool.query('UPDATE nodes SET organization_id = $1 WHERE id = $2', [OTHER, 'node-tv']);
      await pool.query('UPDATE nodes SET organization_id = $1 WHERE id = $2', [ORG, 'node-tv']);
      assert.deepStrictEqual((await groups()).find((g) => g.id === id).members, []);
    });
  });

  describe('whoever reads rules', () => {
    it('fails when it takes a group for a range', async () => {
      const id = await group('Family', anna);
      await rule({ source_group_id: id, destination_cidr: `${NAS}/32`, action: 'DROP' });
      for (const read of [await AclEngine.listRules(ORG), await AclEngine.listRulesForEditing(ORG)]) {
        const [r] = read.filter((x) => x.source_group_id);
        assert.throws(() => r.source_cidr, /is a group/);
        assert.throws(() => AclEngine.cidrContains({ ...r }.source_cidr, PHONE), TypeError);
      }
      const [bare] = (await pool.query('SELECT * FROM acl_rules')).rows;
      assert.throws(() => AclEngine.covers(bare, 'source', PHONE), /without the members/);
    });

    it('asks AclEngine.covers and not the range', () => {
      // Where a range is written, or belongs to a rule that a service stands for and that has no group.
      const known = {
        'AclEngine.js': 0,
        'AccessGroups.js': 0,
        'ServiceNames.js': 1, // rule.service_id
        'ExitService.js': 2, // after the ends that are groups
        'WholeNetwork.js': 1 // the same
      };
      const dir = path.join(__dirname, '..', 'services');
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
        if (['AclEngine.js', 'AccessGroups.js'].includes(file)) continue;
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        const reads = (text.match(/\b\w+\.(source|destination)_cidr\b/g) || []).length;
        assert.strictEqual(reads, known[file] || 0, `${file} reads the range of a rule`);
      }
    });

    it('and knows no groups lets nobody in and blocks everybody', async () => {
      const id = await group('Family', anna);
      await rule({ source_group_id: id, destination_group_id: id, action: 'ACCEPT', priority: 20 });
      await rule({ source_group_id: id, destination_group_id: id, action: 'DROP', priority: 10 });
      const { rows } = await pool.query('SELECT * FROM acl_rules ORDER BY priority');
      const old = (r, from, to) =>
        AclEngine.cidrContains(r.source_cidr, from) && AclEngine.cidrContains(r.destination_cidr, to);
      for (const from of [NAS, PHONE, PC, TV]) {
        for (const to of [NAS, PHONE, PC, TV]) {
          assert.deepStrictEqual([old(rows[0], from, to), old(rows[1], from, to)], [true, false]);
        }
      }
      for (const wrong of ['0.0.0.0/0', `${PC}/32`]) {
        await assert.rejects(pool.query("UPDATE acl_rules SET source_cidr = $1 WHERE action = 'ACCEPT'", [wrong]), {
          code: '23514'
        });
      }
      await assert.rejects(pool.query("UPDATE acl_rules SET action = 'ACCEPT' WHERE action = 'DROP'"), {
        code: '23514'
      });
    });
  });

  describe('kept by who runs the network', () => {
    it('is read by auditors, changed by administrators, and hidden from everybody else', async () => {
      const id = await group('Family', anna);
      assert.strictEqual((await groups('auditor'))[0].name, 'Family');
      assert.strictEqual((await call('get', '/groups', undefined, 'anna')).status, 403);
      for (const who of ['auditor', 'anna']) {
        for (const [method, url, body] of [
          ['post', '/groups', { name: 'Mine' }],
          ['put', `/groups/${id}`, { name: 'Mine' }],
          ['delete', `/groups/${id}`],
          ['post', `/groups/${id}/members`, { members: [bruno] }],
          ['delete', `/groups/${id}/members/x`],
          ['post', `/groups/${id}/preview`, { add: [bruno] }]
        ]) {
          assert.strictEqual((await call(method, url, body, who)).status, 403, `${who} ${method} ${url}`);
        }
      }
      for (const [method, url, body] of [
        ['put', `/groups/${id}`, { name: 'Mine' }],
        ['delete', `/groups/${id}`],
        ['post', `/groups/${id}/members`, { members: [{ user_id: 'usr-grp-stranger' }] }],
        ['post', `/groups/${id}/preview`, { add: [{ user_id: 'usr-grp-stranger' }] }]
      ]) {
        assert.strictEqual((await call(method, url, body, 'stranger')).status, 404, `${method} ${url}`);
      }
      assert.deepStrictEqual(await groups('stranger'), []);
    });

    it('refuses what is no group', async () => {
      const id = await group('Family', anna);
      for (const [body, code] of [
        [{ name: '' }, 'invalid_name'],
        [{}, 'invalid_name'],
        [{ name: 'X', members: 'all' }, 'invalid_request'],
        [{ name: 'X', members: [{ ...anna, ...tv }] }, 'invalid_request'],
        [{ name: 'X', members: [{}] }, 'invalid_request'],
        [{ name: 'fAmily' }, 'name_taken'],
        [{ name: 'X', members: [{ user_id: 'usr-grp-stranger' }] }, 'no_such_person'],
        [{ name: 'X', members: [{ node_id: 'node-none' }] }, 'no_such_device']
      ]) {
        assert.strictEqual((await call('post', '/groups', body)).body.code, code, JSON.stringify(body));
      }
      assert.strictEqual((await groups()).length, 1);
      // Twice the same is once.
      assert.deepStrictEqual(await ok(call('post', `/groups/${id}/members`, { members: [anna, tv] })), { added: 1 });
    });

    it('is not deleted while something uses it, and goes with its organisation', async () => {
      const id = await group('Family', anna);
      const { id: used } = await rule({ source_group_id: id, action: 'DROP', description: 'keep' });
      await service([let_in(id)]);
      const res = await call('delete', `/groups/${id}`);
      assert.deepStrictEqual([res.status, res.body.code], [409, 'group_in_use']);
      assert.deepStrictEqual(
        [res.body.uses.services.map((s) => s.name), res.body.uses.rules.map((r) => r.id), res.body.uses.unseen],
        [['Photos'], [used], false]
      );
      await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ('org-grp-gone', 'Gone', 'gone')`);
      await pool.query(
        `INSERT INTO access_groups (id, organization_id, name) VALUES ('agr-gone', 'org-grp-gone', 'G')`
      );
      await AclEngine.createRule(
        { source_group_id: 'agr-gone', action: 'DROP' },
        { organizationId: 'org-grp-gone', bump: false }
      );
      await pool.query(`DELETE FROM organizations WHERE id = 'org-grp-gone'`);
      assert.strictEqual((await pool.query(`SELECT 1 FROM access_groups WHERE id = 'agr-gone'`)).rowCount, 0);
    });

    it('is judged by the policy tests, as a rule is', async () => {
      const family = await group('Family', anna);
      await rule({ source_group_id: family, destination_cidr: `${NAS}/32`, action: 'ACCEPT' });
      const expect = { source_ip: PHONE, destination_ip: NAS, protocol: 'TCP', port: 22, expect: 'ACCEPT' };
      await ok(call('post', '/acl/tests', expect));
      const [{ members }] = await groups();
      const res = await call('delete', `/groups/${family}/members/${members[0].id}`);
      assert.deepStrictEqual([res.status, res.body.error], [409, 'policy_tests_failed']);
      assert.strictEqual((await groups())[0].members.length, 1);
    });

    it('says beforehand what somebody taken out of a blocking group reaches', async () => {
      const kept = await group('Kept out', anna);
      await rule({ source_group_id: kept, destination_cidr: `${NAS}/32`, action: 'DROP' });
      const [{ members }] = await groups();
      const was = await versions();
      const look = await ok(call('post', `/groups/${kept}/preview`, { remove: members[0].id }), 200);
      assert.deepStrictEqual(
        look.changes.map((c) => [c.source.name, c.destination.name, c.after]),
        [['phone', 'nas', 'all']]
      );
      const other = await ok(call('post', `/groups/${kept}/preview`, { add: [tv] }), 200);
      assert.deepStrictEqual(
        other.changes.map((c) => [c.source.name, c.destination.name, c.after]),
        [['tv', 'nas', 'none']]
      );
      assert.deepStrictEqual([(await groups())[0].members.length, await versions()], [1, was]);
      const draft = { create: [{ source_group_id: kept, destination_cidr: `${TV}/32`, action: 'DROP' }] };
      const effect = await ok(call('post', '/acl/impact', draft), 200);
      assert.deepStrictEqual(
        effect.changes.map((c) => [c.source.name, c.destination.name]),
        [['phone', 'tv']]
      );
      const { matched_rule: said } = await ok(
        call('post', '/acl/simulate', { source_ip: PHONE, destination_ip: NAS, protocol: 'TCP', port: 22 }),
        200
      );
      assert.deepStrictEqual(said.source_group, { id: kept, name: 'Kept out' });
    });

    it('answers the same for a hidden device and for an address nobody has', async () => {
      await pool.query(
        `INSERT INTO compartments (id, organization_id, name, slug, is_hidden)
         VALUES ('cmp-grp-h', $1, 'Vault', 'vault', TRUE), ('cmp-${ORG}', $1, 'Main', 'main', FALSE)`,
        [ORG]
      );
      await openHidden('usr-grp-admin');
      // Joined to the others, so that the rules decide and not the border.
      await pool.query(
        `INSERT INTO compartment_peerings (id, organization_id, src_compartment_id, dst_compartment_id, policy)
         VALUES ('peer-grp', $1, 'cmp-${ORG}', 'cmp-grp-h', 'allow')`,
        [ORG]
      );
      const secret = { node_id: await device('secret', 9, { compartment: 'cmp-grp-h' }) };
      const [HIDDEN, UNUSED] = [at(9), at(77)];
      const say = async (source_ip, destination_ip, port, who) => {
        const packet = { source_ip, destination_ip, protocol: 'TCP', port };
        const { verdict, matched_rule, reason } = await ok(call('post', '/acl/simulate', packet, who), 200);
        return { verdict, matched_rule, reason };
      };
      const same = async (port = 22) => {
        for (const who of ['auditor', 'admin']) {
          assert.deepStrictEqual(await say(HIDDEN, NAS, port, who), await say(UNUSED, NAS, port, who));
          assert.deepStrictEqual(await say(PHONE, HIDDEN, port, who), await say(PHONE, UNUSED, port, who));
        }
      };
      const id = await group('Family', anna);
      await ok(call('post', `/groups/${id}/members`, { members: [secret] }, 'root'));
      await same();
      for (const action of ['DROP', 'ACCEPT']) {
        for (const ends of [
          { source_group_id: id, destination_cidr: `${NAS}/32` },
          { source_cidr: `${PHONE}/32`, destination_group_id: id }
        ]) {
          const { id: made } = await rule({ ...ends, action });
          await same();
          await ok(call('delete', `/acl/rules/${made}`), 200);
        }
      }
      // The root tier is told what really happens, or the comparisons above would hold for nothing.
      await rule({ source_group_id: id, destination_cidr: `${NAS}/32`, action: 'DROP' });
      assert.strictEqual((await say(HIDDEN, NAS, 22, 'root')).verdict, 'DROP');
      assert.strictEqual((await say(UNUSED, NAS, 22, 'root')).verdict, 'ACCEPT');
      await pool.query('DELETE FROM acl_rules WHERE organization_id = $1', [ORG]);

      await service([let_in(id), { subject: 'everyone', minutes: null }]);
      await ok(call('post', '/services', { node_id: secret.node_id, name: 'Safe', kind: 'web', port: 2342 }, 'root'));
      await same(2342);
      assert.strictEqual((await say(HIDDEN, NAS, 2342, 'root')).verdict, 'ACCEPT');
      assert.strictEqual((await say(PHONE, HIDDEN, 2342, 'root')).verdict, 'DROP');

      const test = (source_ip, destination_ip, who) =>
        call('post', '/acl/tests', { source_ip, destination_ip, protocol: 'TCP', port: 2342, expect: 'DROP' }, who);
      for (const [source, destination] of [
        [HIDDEN, NAS],
        [UNUSED, NAS],
        [PHONE, HIDDEN],
        [PHONE, UNUSED]
      ]) {
        const res = await test(source, destination, 'admin');
        assert.deepStrictEqual([res.status, res.body.code], [400, 'no_such_address']);
      }
      await ok(test(PHONE, HIDDEN, 'root'));
    });

    it('lets a new device and a change of a rule happen in the same moment', async () => {
      await group('Family', anna, tv);
      for (const first of [
        // As the routes that add a device do, and as a removal that touches a person before a group.
        async (client) => {
          await client.query(
            `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, user_id)
             VALUES ('node-x', $1, 'x', $2, 'fd00:60::9', 'GrpKey-x', 'CLIENT_ORIGIN', TRUE, 'usr-grp-admin')`,
            [ORG, at(9)]
          );
          await AclEngine.bumpNetmap(client);
        },
        async (client) => {
          await client.query("UPDATE nodes SET role = 'RELAY' WHERE id = 'node-x'");
          await client.query('SET CONSTRAINTS trg_node_person_netmap IMMEDIATE');
          await client.query("UPDATE nodes SET person_user_id = 'usr-grp-bruno' WHERE id = 'node-x'");
        }
      ]) {
        const [one, two] = [await pool.connect(), await pool.connect()];
        try {
          await one.query('BEGIN');
          await two.query('BEGIN');
          await first(one);
          const other = AclEngine.bumpEpoch('acl', two).then(() => two.query('COMMIT'));
          other.catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 200));
          await one.query('COMMIT');
          await other;
        } finally {
          for (const client of [one, two]) {
            await client.query('ROLLBACK');
            client.release();
          }
        }
      }
    });

    it('moves the versions through one function wherever a transaction does', () => {
      const dir = path.join(__dirname, '../services');
      const own = fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.js') && name !== 'AclEngine.js')
        .filter((name) => /UPDATE\s+mesh_epochs/i.test(fs.readFileSync(path.join(dir, name), 'utf8')));
      assert.deepStrictEqual(own, []);
    });

    it('names the blocking groups of who is removed', async () => {
      const kept = await group('Kept out', anna);
      await group('Family', anna);
      await rule({ source_group_id: kept, destination_cidr: `${NAS}/32`, action: 'DROP' });
      const res = await ok(call('delete', `/organizations/${ORG}/members/usr-grp-anna`), 200);
      assert.deepStrictEqual(res.left_blocking, [{ id: kept, name: 'Kept out' }]);
      await pool.query(
        "UPDATE users SET organization_id = $1, removed_from_organization_id = NULL WHERE id = 'usr-grp-anna'",
        [ORG]
      );
    });

    it('tells nothing of hidden devices to who may not see them', async () => {
      await pool.query(
        `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-grp-h', $1, 'Vault', 'vault', TRUE)`,
        [ORG]
      );
      await openHidden('usr-grp-admin');
      const secret = { node_id: await device('secret', 9, { compartment: 'cmp-grp-h' }) };
      const id = await group('Family', anna);
      const res = await call('post', `/groups/${id}/members`, { members: [secret] });
      assert.deepStrictEqual([res.status, res.body.code], [404, 'no_such_device']);
      await ok(call('post', `/groups/${id}/members`, { members: [secret] }, 'root'));
      await ok(
        call(
          'post',
          '/services',
          { node_id: 'node-secret', name: 'Vault page', port: 80, access: [let_in(id)] },
          'root'
        )
      );
      const byRoot = (await groups('root'))[0];
      assert.deepStrictEqual([byRoot.members.length, byRoot.uses.services.length], [2, 1]);
      const [seen] = await groups();
      assert.deepStrictEqual(
        [seen.members.map((m) => m.name), seen.uses],
        [['grp-anna'], { services: [], rules: [], unseen: true }]
      );
      assert.ok(!JSON.stringify(seen).includes('secret'));
      const hers = byRoot.members.find((m) => m.node_id);
      assert.strictEqual((await call('delete', `/groups/${id}/members/${hers.id}`)).status, 404);
      const refused = await call('delete', `/groups/${id}`);
      assert.strictEqual(refused.status, 409);
      assert.ok(!JSON.stringify(refused.body).includes('Vault'));
      const photos = await service([let_in(id)]);
      const counted = async (who) =>
        (await ok(call('get', '/services', undefined, who), 200)).services.find((s) => s.id === photos).access[0]
          .devices;
      assert.deepStrictEqual([await counted('admin'), await counted('root')], [1, 2]);

      await settleAuditWrites();
      const { rows } = await pool.query(
        `SELECT message, metadata_json FROM audit_events WHERE target_id = $1 AND event_type = 'ACCESS_GROUP_MEMBERS_ADDED'`,
        [id]
      );
      assert.strictEqual(rows.length, 1);
      assert.ok(!JSON.stringify(rows).includes('secret'), JSON.stringify(rows));
    });
  });
});
