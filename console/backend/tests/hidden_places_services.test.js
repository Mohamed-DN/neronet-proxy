// A hidden group belongs to the opening passwords it was opened for (ADR 0098), in services, groups, passes, file
// spaces, keys and checks. Two administrators have an opening password each, and the group is open to one of them.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const { openTo, keepAlone, NONE, EVERYTHING } = require('../services/HiddenGroups');
const AccessGroups = require('../services/AccessGroups');
const ConnectKeys = require('../services/ConnectKeys');
const FileSpaces = require('../services/FileSpaces');
const ServiceCheck = require('../services/ServiceCheck');
const ServiceNames = require('../services/ServiceNames');

const ORG = 'org-hp';
const VAULT = 'cmp-hp-vault';
const nodeId = (name) => `node-hp-${name}`;

describe('services of a hidden group, and two opening passwords', () => {
  let db;
  let pool;
  let app;
  let open; // a service everybody sees
  let vaulted; // a service of a device in the hidden group
  const as = {};
  const place = {};

  const call = (who, method, path, body) => request(app)[method](`/api${path}`).set(as[who]).send(body);
  async function ok(who, method, path, body, status = 200) {
    const res = await call(who, method, path, body);
    assert.strictEqual(res.status, status, `${who} ${method} ${path}: ${JSON.stringify(res.body)}`);
    return res.body;
  }
  const said = async (who, method, path, body) => {
    const res = await call(who, method, path, body);
    return [res.status, res.body];
  };
  /** Ben, opened or not, is answered alike, and nothing of the hidden group is in it. */
  async function ordinary(method, path, body) {
    const plain = await said('ben', method, path, body);
    assert.deepStrictEqual(await said('benOpen', method, path, body), plain, `${method} ${path}`);
    assert.ok(!/vault/i.test(JSON.stringify(plain[1])), JSON.stringify(plain[1]));
    return plain;
  }

  async function device(name, n, { compartment = null, person = null, more = {} } = {}) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, user_id,
                          person_user_id, person_source, compartment_id, last_heartbeat)
       VALUES ($1, $2, $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, 'usr-hp-ada', $7, $8, $9, NOW())`,
      [
        nodeId(name),
        ORG,
        name,
        `100.64.77.${n}`,
        `fd00:77::${n}`,
        crypto.randomBytes(32).toString('hex'),
        person,
        person && 'assigned',
        compartment
      ]
    );
    for (const [column, value] of Object.entries(more)) {
      await pool.query(`UPDATE nodes SET ${column} = $2 WHERE id = $1`, [nodeId(name), value]);
    }
  }
  const make = async (who, node, name, port) =>
    (await ok(who, 'post', '/services', { node_id: nodeId(node), name, kind: 'web', port }, 201)).service.id;
  const opened = async (name) => {
    const id = `usr-hp-${name}`;
    const claims = { sub: id, id, username: `hp-${name}`, role: 'user', organization_id: ORG };
    const token = await issueConsoleTestToken({ ...claims, compartment_access: 'root' });
    const { rows } = await pool.query('SELECT hidden_place FROM users WHERE id = $1', [id]);
    return [{ Authorization: `Bearer ${token}` }, rows[0].hidden_place];
  };

  before(async () => {
    db = await setupTestDatabase('hidden_places_services');
    ({ pool } = db);
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [ORG]);
    for (const [name, role] of [
      ['ada', 'admin'],
      ['ben', 'admin'],
      ['anna', 'member']
    ]) {
      const id = `usr-hp-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', 'user', $3)`,
        [id, `hp-${name}`, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role
      ]);
      const claims = { sub: id, id, username: `hp-${name}`, role: 'user', organization_id: ORG };
      as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
    }
    // Before there is a hidden group: each gets a place, which opens nothing yet.
    [as.adaOpen, place.ada] = await opened('ada');
    [as.benOpen, place.ben] = await opened('ben');
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ($1, $2, 'Vault', 'vault', TRUE)`,
      [VAULT, ORG]
    );
    await openTo(pool, VAULT, place.ada);

    await device('nas', 1, {
      more: {
        profile_gateway_endpoint: 'vpn.example.org:51820',
        node_capabilities: ['pass-end-v1', 'rule-end-v1']
      }
    });
    await device('vaultbox', 2, { compartment: VAULT });
    await device('vaultphone', 3, { compartment: VAULT, person: 'usr-hp-anna' });
    open = await make('adaOpen', 'nas', 'Photos', 80);
    vaulted = await make('adaOpen', 'vaultbox', 'Vaultpage', 443);
    await ok('adaOpen', 'post', `/services/${open}/access`, { subject: 'user', id: 'usr-hp-anna', minutes: null }, 201);
  });

  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    if (db) await db.cleanup();
  });

  it('shows and changes a service of it for who has the group, and nobody else', async () => {
    const mine = (await ok('adaOpen', 'get', '/services')).services;
    assert.deepStrictEqual(mine.map((s) => s.id).sort(), [open, vaulted].sort());
    assert.deepStrictEqual(
      (await ordinary('get', '/services'))[1].services.map((s) => s.id),
      [open]
    );
    for (const [method, path, body] of [
      ['put', '', { name: 'Taken' }],
      ['post', '/access', { subject: 'everyone', minutes: null }],
      ['delete', '/access/sgr-none', undefined],
      ['delete', '/troubles/chk-none', undefined],
      ['delete', '', undefined]
    ]) {
      const [status, answer] = await ordinary(method, `/services/${vaulted}${path}`, body);
      assert.deepStrictEqual([status, answer.code], [404, 'no_such_service'], `${method} ${path}`);
    }
    const onIt = { node_id: nodeId('vaultbox'), name: 'Other', kind: 'web', port: 81 };
    assert.strictEqual((await ordinary('post', '/services', onIt))[1].code, 'no_such_device');
    await ok('adaOpen', 'put', `/services/${vaulted}`, { description: 'kept' });
    await ok('adaOpen', 'post', `/services/${vaulted}/access`, { subject: 'everyone', minutes: null }, 201);
    const [kept] = (await ok('adaOpen', 'get', '/services')).services.filter((s) => s.id === vaulted);
    await ok('adaOpen', 'delete', `/services/${vaulted}/access/${kept.access[0].id}`);
  });

  it('neither counts, names nor takes away the access of a device of it', async () => {
    const access = { subject: 'device', id: nodeId('vaultphone'), minutes: null };
    assert.strictEqual((await ordinary('post', `/services/${open}/access`, access))[1].code, 'no_such_device');
    const { access: given } = await ok('adaOpen', 'post', `/services/${open}/access`, access, 201);
    const accessOf = async (who) =>
      (await ok(who, 'get', '/services')).services.find((s) => s.id === open).access.map((a) => [a.subject, a.devices]);
    assert.deepStrictEqual(await accessOf('adaOpen'), [
      ['user', 1],
      ['device', 1]
    ]);
    await ordinary('get', '/services');
    assert.deepStrictEqual(await accessOf('benOpen'), [['user', 0]]);
    const [status, answer] = await ordinary('delete', `/services/${open}/access/${given.id}`);
    assert.deepStrictEqual([status, answer.code], [404, 'no_such_access']);
    await ok('adaOpen', 'delete', `/services/${open}/access/${given.id}`);
  });

  it('keeps it out of groups of people and devices, and out of what a full one refuses', async () => {
    const { group } = await ok('adaOpen', 'post', '/groups', { name: 'Family' }, 201);
    const secret = { members: [{ node_id: nodeId('vaultbox') }] };
    assert.strictEqual((await ordinary('post', `/groups/${group.id}/members`, secret))[1].code, 'no_such_device');
    await ok('adaOpen', 'post', `/groups/${group.id}/members`, secret, 201);
    await ok('adaOpen', 'post', `/services/${vaulted}/access`, { subject: 'group', id: group.id, minutes: null }, 201);

    const [seen] = (await ok('adaOpen', 'get', '/groups')).groups;
    assert.deepStrictEqual([seen.members.map((m) => m.name), seen.uses.unseen], [['vaultbox'], false]);
    assert.deepStrictEqual(
      seen.uses.services.map((s) => s.id),
      [vaulted]
    );
    const [other] = (await ordinary('get', '/groups'))[1].groups;
    assert.deepStrictEqual([other.members, other.uses.services], [[], []]);
    const out = await ordinary('delete', `/groups/${group.id}/members/${seen.members[0].id}`);
    assert.strictEqual(out[1].code, 'no_such_member');
    // The preview of a change counts the devices of this reader, and takes out no member they do not see.
    const preview = `/groups/${group.id}/preview`;
    const joins = { add: [{ user_id: 'usr-hp-anna' }] };
    const [, plain] = await ordinary('post', preview, joins);
    assert.deepStrictEqual([plain.devices, (await ok('adaOpen', 'post', preview, joins)).devices], [1, 3]);
    assert.strictEqual((await ordinary('post', preview, { remove: seen.members[0].id }))[1].code, 'no_such_member');
    assert.strictEqual((await ordinary('delete', `/groups/${group.id}`))[1].code, 'group_in_use');

    // As many of the hidden group as a group holds: who does not see them is not refused because of them.
    await pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, compartment_id, user_id)
       SELECT 'node-hp-many-' || n, $1, 'vaultmany' || n, '100.64.78.' || n, 'fd00:78::' || n, 'HpKey-' || n,
              'CLIENT_ORIGIN', $2, 'usr-hp-ada' FROM generate_series(1, $3::int) n`,
      [ORG, VAULT, AccessGroups.MAX_MEMBERS]
    );
    await pool.query(
      `INSERT INTO access_group_members (id, group_id, node_id)
       SELECT 'agm-many-' || n, $1, 'node-hp-many-' || n FROM generate_series(1, $2::int) n`,
      [group.id, AccessGroups.MAX_MEMBERS]
    );
    const anna = { members: [{ user_id: 'usr-hp-anna' }] };
    await ok('benOpen', 'post', `/groups/${group.id}/members`, anna, 201);
    const ben = { members: [{ user_id: 'usr-hp-ben' }] };
    assert.strictEqual((await ok('adaOpen', 'post', `/groups/${group.id}/members`, ben, 409)).code, 'too_many_members');
    await pool.query("DELETE FROM nodes WHERE id LIKE 'node-hp-many-%'");
    await pool.query('DELETE FROM service_grants WHERE group_id = $1', [group.id]);
    await pool.query('DELETE FROM access_groups WHERE id = $1', [group.id]);
  });

  it('makes a pass for a service of it for who has the group only', async () => {
    // Joined to where a pass stands, or the service would not open to it.
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug) VALUES ($1, $2, 'Main', 'main')
       ON CONFLICT DO NOTHING`,
      [`cmp-${ORG}`, ORG]
    );
    await pool.query(
      `INSERT INTO compartment_peerings (id, organization_id, src_compartment_id, dst_compartment_id, policy)
       VALUES ('peer-hp', $1, $2, $3, 'allow')`,
      [ORG, `cmp-${ORG}`, VAULT]
    );
    const wanted = {
      name: 'Visitor',
      public_key: crypto.randomBytes(32).toString('base64'),
      preshared_key: crypto.randomBytes(32).toString('base64'),
      service_ids: [vaulted],
      minutes: 60
    };
    const [status, answer] = await ordinary('post', '/passes', wanted);
    assert.deepStrictEqual([status, answer.code], [404, 'no_such_service']);
    const made = await ok('adaOpen', 'post', '/passes', wanted, 201);
    assert.deepStrictEqual(
      made.pass.services.map((s) => s.id),
      [vaulted]
    );
    const [, listed] = await ordinary('get', '/passes');
    assert.deepStrictEqual(listed.passes[0].services, []);
    await ok('adaOpen', 'delete', `/passes/${made.pass.id}`, undefined, 204);
  });

  it('does not say to a file server or a key what runs in it', async () => {
    await pool.query(
      `INSERT INTO space_providers (id, organization_id, name, host, max_gib, everyone_may_ask, service_id, token_hash)
       VALUES ('spp-hp', $1, 'Files', 'files', 5, FALSE, $2, 'hp-hash')`,
      [ORG, vaulted]
    );
    const at = async (who) => {
      const [listed] = (await ok(who, 'get', '/spaces')).providers;
      return [listed.service_id, listed.service_hidden];
    };
    assert.deepStrictEqual(await at('adaOpen'), [vaulted, undefined]);
    assert.deepStrictEqual(await at('benOpen'), [null, true]);
    await ordinary('get', '/spaces');
    await assert.rejects(FileSpaces.changeProvider(ORG, 'spp-hp', { service_id: vaulted }, { sight: place.ben }), {
      code: 'no_such_service'
    });
    await FileSpaces.changeProvider(ORG, 'spp-hp', { service_id: vaulted }, { sight: place.ada });

    await pool.query("UPDATE services SET lan_host = '192.168.7.9', lan_port = 443, wake = TRUE WHERE id = $1", [
      vaulted
    ]);
    await pool.query(
      `INSERT INTO connect_keys (id, organization_id, name, key_hash, can, wake_service_id, created_by, expires_at)
       VALUES ('cnk-hp', $1, 'Waker', $2, '{wake}', $3, 'usr-hp-ada', NOW() + INTERVAL '1 day')`,
      [ORG, 'a'.repeat(64), vaulted]
    );
    const wakes = async (sight) => (await ConnectKeys.list(ORG, { sight }))[0].wakes;
    assert.deepStrictEqual(
      [await wakes(place.ada), await wakes(place.ben), await wakes(NONE)],
      ['Vaultpage', null, null]
    );
    await ordinary('get', '/connect-keys');
    const make = (name, sight) =>
      ConnectKeys.create(
        ORG,
        { name: `for ${name}`, can: ['wake'], days: 1, wakeServiceId: vaulted },
        { id: `usr-hp-${name}`, username: `hp-${name}` },
        { proof: {}, sight }
      );
    await assert.rejects(make('ben', place.ben), { code: 'cannot_be_woken' });
    assert.ok((await make('ada', place.ada)).key);
  });

  it('knows the address of a service of it for who has the group only', async () => {
    const { rows } = await pool.query('SELECT HOST(mesh_address) AS at FROM services WHERE id = $1', [vaulted]);
    const behind = (sight) => ServiceNames.deviceBehind(rows[0].at, ORG, sight);
    assert.strictEqual((await behind(place.ada))?.name, 'Vaultpage');
    assert.deepStrictEqual([await behind(place.ben), await behind(NONE)], [null, null]);
  });

  it('names a failing assertion about something in it to who has the group only', async () => {
    const { group } = await ok('adaOpen', 'post', '/groups', { name: 'Guests' }, 201);
    // Broken already, so that every change is refused.
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect, description)
       VALUES ('apt-hp', $1, '100.64.77.3', '100.64.77.1', 'TCP', 9999, 'DROP', 'vault stays out')`,
      [ORG]
    );
    const service = { node_id: nodeId('nas'), name: 'Extra', kind: 'web', port: 8080 };
    const pass = {
      name: 'Visitor',
      public_key: crypto.randomBytes(32).toString('base64'),
      preshared_key: crypto.randomBytes(32).toString('base64'),
      service_ids: [open],
      minutes: 60
    };
    for (const [path, body] of [
      ['/services', service],
      [`/groups/${group.id}/members`, { members: [{ user_id: 'usr-hp-anna' }] }],
      ['/passes', pass]
    ]) {
      const [status, answer] = await ordinary('post', path, body);
      assert.deepStrictEqual([status, answer], [409, { error: 'policy_tests_failed', failures: [] }], path);
      const { failures } = await ok('adaOpen', 'post', path, body, 409);
      assert.deepStrictEqual(
        failures.map((f) => f.description),
        ['vault stays out'],
        path
      );
    }
    await pool.query("DELETE FROM acl_policy_tests WHERE id = 'apt-hp'");
    await pool.query('DELETE FROM access_groups WHERE id = $1', [group.id]);
  });

  it('lets only the same sight read what an opened session was told', async () => {
    const ask = (who) => ok(who, 'post', `/services/${open}/checks`, { person: 'usr-hp-anna' }, 201);
    const read = async (who, id) => (await call(who, 'get', `/services/${open}/checks/${id}`)).status;
    const told = await ask('adaOpen');
    assert.deepStrictEqual(
      told.devices.map((d) => d.name),
      ['vaultphone']
    );
    assert.ok(!('sight' in told) && !('as_root' in told));
    assert.ok(!JSON.stringify(told).includes(place.ada));
    assert.strictEqual(await read('adaOpen', told.id), 200);
    assert.strictEqual(await read('ada', told.id), 404);

    // What an ordinary session was told, an opened one reads too.
    const plain = await ask('ada');
    assert.deepStrictEqual(plain.devices, []);
    assert.deepStrictEqual([await read('ada', plain.id), await read('adaOpen', plain.id)], [200, 200]);

    // Ben's two sessions are told the same about the same person.
    const { id: first, ...one } = await ask('ben');
    const { id: second, ...two } = await ask('benOpen');
    assert.deepStrictEqual(two, one);
    assert.notStrictEqual(first, second);

    // Another place of the same person, with the same group open to it, is another sight.
    const before = place.ada;
    await pool.query('UPDATE users SET hidden_place = gen_random_uuid() WHERE id = $1', ['usr-hp-ada']);
    [as.adaAnew, place.ada] = await opened('ada');
    assert.notStrictEqual(place.ada, before);
    await openTo(pool, VAULT, place.ada);
    assert.strictEqual(await read('adaAnew', told.id), 404);

    // The same place after the group was taken from it.
    const fresh = await ask('adaAnew');
    assert.strictEqual(await read('adaAnew', fresh.id), 200);
    await keepAlone(VAULT, place.ben);
    assert.strictEqual(await read('adaAnew', fresh.id), 404);
    await openTo(pool, VAULT, place.ada);

    // One kept without its sight is for the server alone.
    await pool.query("UPDATE service_checks SET found = found - 'sight' WHERE id = $1", [fresh.id]);
    assert.strictEqual(await read('adaAnew', fresh.id), 404);
    const bySight = (sight) =>
      ServiceCheck.read(ORG, open, fresh.id, 'usr-hp-ada', { administers: true, sight }).then(
        (found) => found.id,
        (err) => err.code
      );
    assert.deepStrictEqual([await bySight(EVERYTHING), await bySight(place.ada)], [fresh.id, 'no_such_check']);
  });
});
