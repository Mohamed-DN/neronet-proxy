// A hidden group belongs to the opening passwords it was opened for (ADR 0098): the lines of the map and who holds them.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const AccountRemoval = require('../services/AccountRemoval');
const hiddenGroups = require('../scripts/hidden-groups');
const { settleAuditWrites } = require('../utils/audit');

const ORG = 'org-places';
const DEFAULT = `cmp-${ORG}`;

describe('hidden groups and their places', () => {
  let db;
  let pool;
  let app;
  const as = {};

  const call = (who, method, url, body) => {
    const req = request(app)[method](`/api/compartments${url}`).set('Authorization', `Bearer ${as[who]}`);
    return body === undefined ? req : req.send(body);
  };
  const answer = async (...args) => {
    const res = await call(...args);
    return { status: res.status, body: res.body };
  };
  const ok = async (status, ...args) => {
    const res = await call(...args);
    assert.strictEqual(res.status, status, `${args.slice(0, 3).join(' ')}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const make = async (who, name, extra = {}) => (await ok(201, who, 'post', '', { name, ...extra })).compartment;
  const seen = async (who) => (await ok(200, who, 'get', '')).compartments.map((c) => c.id);
  const openedBy = async (group) =>
    (
      await pool.query(
        `SELECT u.username FROM hidden_openings o JOIN users u ON u.hidden_place = o.place
          WHERE o.compartment_id = $1 ORDER BY u.username`,
        [group]
      )
    ).rows.map((r) => r.username);
  const groupOf = async (node) =>
    (await pool.query('SELECT compartment_id FROM nodes WHERE id = $1', [node])).rows[0].compartment_id;
  const rowOf = async (group) => (await pool.query('SELECT * FROM compartments WHERE id = $1', [group])).rows[0];

  async function person(name, role, { opening = false, tier = 'standard', org = ORG } = {}) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, password_hash_root, role, organization_id)
       VALUES ($1::varchar, $1::varchar, $1::varchar || '@example.test', 'x', $2, 'user', $3)`,
      [name, opening ? `hash-${name}` : null, org]
    );
    await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `m-${name}`,
      name,
      org,
      role
    ]);
    as[name] = await issueConsoleTestToken({
      id: name,
      username: name,
      role: 'user',
      organization_id: org,
      compartment_access: tier
    });
  }

  async function device(id, group, n) {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, compartment_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, is_quarantined)
       VALUES ($1::varchar, $2, $3, 'olga', $1::varchar, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, FALSE)`,
      [id, ORG, group, `10.88.0.${n}`, `fd00:88::${n}`, `PlacesKey${n}`.padEnd(44, 'x')]
    );
  }

  let lab; // everybody's
  let vault; // anna's
  let bensVault; // ben's

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES
         ($1, 'Places', 'places', 'open'), ('org-elsewhere', 'Elsewhere', 'elsewhere', 'open')`,
      [ORG]
    );
    await person('olga', 'owner'); // an ordinary session
    await person('anna', 'owner', { opening: true, tier: 'root' });
    await person('ben', 'admin', { opening: true, tier: 'root' });
    await person('carl', 'member'); // no opening password
    await person('nina', 'admin', { opening: true, tier: 'root' }); // opened, and nothing is open to them
    await person('zoe', 'owner', { opening: true, org: 'org-elsewhere' });

    await ok(200, 'olga', 'get', ''); // makes the default line
    lab = await make('olga', 'Lab');
    vault = await make('anna', 'Vault', { is_hidden: true });
    bensVault = await make('ben', 'Vault', { is_hidden: true }); // the name is free to him
    await device('pl-lab', lab.id, 1);
    await device('pl-vault', vault.id, 2);
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('opens a new hidden group for its maker and nobody else', async () => {
    assert.deepStrictEqual(await openedBy(vault.id), ['anna']);
    assert.deepStrictEqual(await openedBy(bensVault.id), ['ben']);
    assert.ok((await seen('anna')).includes(vault.id));
    assert.ok(!(await seen('anna')).includes(bensVault.id));
    assert.ok(!(await seen('ben')).includes(vault.id));
  });

  it('answers a session that the group is not open to as one asked about a group that is not there', async () => {
    await ok(201, 'anna', 'post', '/peerings/create', { src_compartment_id: lab.id, dst_compartment_id: vault.id });
    const [peering] = (await ok(200, 'anna', 'get', '/peerings/list')).peerings;
    assert.strictEqual(peering.dst_compartment_id, vault.id);

    const asked = (id, peeringId) => [
      ['get', `/${id}`],
      ['put', `/${id}`, { name: 'Taken over' }],
      ['put', `/${id}`, { is_hidden: false }],
      ['delete', `/${id}`],
      ['post', `/${id}/members`, { node_ids: ['pl-lab'] }],
      ['post', `/${id}/split`, { name: 'Half', node_ids: ['pl-vault'] }],
      ['post', `/${id}/preview-split`, { node_ids: ['pl-vault'] }],
      ['post', `/${id}/merge`, { into: lab.id }],
      ['post', `/${lab.id}/merge`, { into: id }],
      ['post', '/preview-move', { node_ids: ['pl-lab'], to: id }],
      ['post', '/peerings/create', { src_compartment_id: lab.id, dst_compartment_id: id }],
      ['delete', `/peerings/${peeringId}`],
      ['post', `/${id}/openers`, { user_id: 'nina' }],
      ['delete', `/${id}/openers`]
    ];
    const none = asked('cmp-nothing', 'peer-nothing');
    for (const [i, [method, url, body]] of asked(vault.id, peering.id).entries()) {
      const got = await answer('nina', method, url, body);
      assert.strictEqual(got.status, 404, `${method} ${url}: ${JSON.stringify(got.body)}`);
      assert.deepStrictEqual(got, await answer('nina', ...none[i]), `${method} ${url}`);
      assert.deepStrictEqual(got, await answer('olga', method, url, body), `${method} ${url}`);
    }
    assert.strictEqual((await rowOf(vault.id)).name, 'Vault');
    assert.strictEqual((await rowOf(vault.id)).is_hidden, true);
    assert.strictEqual(await groupOf('pl-vault'), vault.id);
    assert.deepStrictEqual(await openedBy(vault.id), ['anna']);
    assert.strictEqual((await ok(200, 'anna', 'get', '/peerings/list')).peerings.length, 1);

    // What names no group, or a device in one: the answer of an ordinary session, and nothing of the device.
    for (const [method, url, body] of [
      ['get', ''],
      ['get', '/peerings/list'],
      ['post', '/preview-move', { node_ids: ['pl-vault'], to: lab.id }],
      ['post', `/${lab.id}/members`, { node_ids: ['pl-vault'] }],
      ['put', '/reorder', { ids: [vault.id, lab.id] }]
    ]) {
      const got = await answer('nina', method, url, body);
      assert.deepStrictEqual(got, await answer('olga', method, url, body), `${method} ${url}`);
      assert.ok(!JSON.stringify(got.body).includes('pl-vault'), `${method} ${url}`);
      assert.ok(!JSON.stringify(got.body).includes(vault.id) || got.status === 400, `${method} ${url}`);
    }
    assert.strictEqual(await groupOf('pl-vault'), vault.id);
  });

  it('lets who has it open see and do everything as before', async () => {
    assert.strictEqual((await ok(200, 'anna', 'get', `/${vault.id}`)).compartment.name, 'Vault');
    await ok(200, 'anna', 'put', `/${vault.id}`, { line_colour: 'red' });
    const preview = await ok(200, 'anna', 'post', '/preview-move', { node_ids: ['pl-vault'], to: DEFAULT });
    assert.strictEqual(preview.ignored, 0);
    await device('pl-spare', DEFAULT, 3);
    assert.deepStrictEqual((await ok(200, 'anna', 'post', `/${vault.id}/members`, { node_ids: ['pl-spare'] })).moved, [
      'pl-spare'
    ]);
    const split = await ok(201, 'anna', 'post', `/${vault.id}/split`, { name: 'Annex', node_ids: ['pl-spare'] });
    assert.strictEqual(split.compartment.is_hidden, true);
    assert.strictEqual(split.peerings_not_inherited.count, 1);
    await ok(200, 'anna', 'put', '/reorder', { ids: [split.compartment.id, vault.id] });
    await ok(200, 'anna', 'post', `/${split.compartment.id}/merge`, { into: vault.id });
    assert.strictEqual(await groupOf('pl-spare'), vault.id);
    assert.deepStrictEqual(await openedBy(vault.id), ['anna']);
  });

  it('does not tell of a group out of sight by a name, a slug or a number', async () => {
    const highest = async (who) => Math.max(...(await ok(200, who, 'get', '')).compartments.map((c) => c.sort_order));
    await ok(200, 'anna', 'put', `/${vault.id}`, { sort_order: 900 });

    for (const who of ['olga', 'nina']) {
      const before = await highest(who);
      const made = await make(who, who === 'olga' ? 'VAULT' : 'Annex of nina');
      assert.strictEqual(made.sort_order, before + 1);
      assert.strictEqual(made.slug, made.name.toLowerCase().replaceAll(' ', '-'));
      await ok(200, who, 'delete', `/${made.id}`);
    }
    const other = await make('olga', 'Other');
    await ok(200, 'olga', 'put', `/${other.id}`, { name: 'vault' });
    // In sight it is taken, as ever.
    assert.strictEqual((await call('anna', 'post', '', { name: 'Vault' })).status, 409);
    await ok(200, 'olga', 'delete', `/${other.id}`);
  });

  it('moves a hidden group out of the way of a slug instead of refusing it', async () => {
    // As made before slugs of hidden groups had an ending.
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-old', $1, 'Black', 'black', TRUE)`,
      [ORG]
    );
    await pool.query(
      `INSERT INTO hidden_openings (compartment_id, place) SELECT 'cmp-old', hidden_place FROM users WHERE id = 'anna'`
    );
    assert.strictEqual((await call('anna', 'post', '', { name: 'Black' })).status, 409);

    const made = await make('olga', 'Black');
    assert.strictEqual(made.slug, 'black');
    assert.match((await rowOf('cmp-old')).slug, /^black-[0-9a-f]{8}$/);
    assert.match(vault.slug, /^vault-[0-9a-f]{8}$/);
    // The default group keeps its slug to itself, whoever asks.
    for (const who of ['olga', 'anna'])
      assert.strictEqual((await call(who, 'post', '', { name: 'Default' })).status, 409);
  });

  it('opens a group that is made hidden for who hides it, and for nobody once it is shown', async () => {
    const shelf = await make('olga', 'Shelf');
    assert.strictEqual((await call('olga', 'put', `/${shelf.id}`, { is_hidden: true })).status, 403);
    await ok(200, 'ben', 'put', `/${shelf.id}`, { is_hidden: true });
    assert.deepStrictEqual(await openedBy(shelf.id), ['ben']);
    assert.ok(!(await seen('anna')).includes(shelf.id));
    await ok(200, 'ben', 'put', `/${shelf.id}`, { is_hidden: false });
    assert.deepStrictEqual(await openedBy(shelf.id), []);
    assert.ok((await seen('olga')).includes(shelf.id));
  });

  it('gives a group to another opening password with one answer for everybody asked for', async () => {
    const places = async () =>
      (await pool.query('SELECT COUNT(*)::int AS n FROM hidden_openings WHERE compartment_id = $1', [vault.id])).rows[0]
        .n;
    for (const user_id of ['carl', 'zoe', 'nobody-at-all', 'anna']) {
      assert.deepStrictEqual(await answer('anna', 'post', `/${vault.id}/openers`, { user_id }), {
        status: 200,
        body: { success: true }
      });
    }
    assert.strictEqual(await places(), 1);
    assert.strictEqual((await call('anna', 'post', `/${vault.id}/openers`, {})).status, 400);
    assert.strictEqual((await call('carl', 'post', `/${vault.id}/openers`, { user_id: 'carl' })).status, 403);
    assert.strictEqual((await call('anna', 'post', `/${lab.id}/openers`, { user_id: 'ben' })).status, 404);

    assert.deepStrictEqual(await answer('anna', 'post', `/${vault.id}/openers`, { user_id: 'ben' }), {
      status: 200,
      body: { success: true }
    });
    assert.deepStrictEqual(await openedBy(vault.id), ['anna', 'ben']);
    assert.ok((await seen('ben')).includes(vault.id));

    assert.deepStrictEqual(await answer('anna', 'delete', `/${vault.id}/openers`), {
      status: 200,
      body: { success: true }
    });
    assert.deepStrictEqual(await openedBy(vault.id), ['anna']);
    assert.ok(!(await seen('ben')).includes(vault.id));

    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT DISTINCT event_type, target_id FROM audit_events WHERE event_type LIKE 'VAULT\\_OPENER%' ORDER BY 1"
    );
    assert.deepStrictEqual(rows, [
      { event_type: 'VAULT_OPENERS_REMOVED', target_id: vault.id },
      { event_type: 'VAULT_OPENER_ADDED', target_id: vault.id }
    ]);
  });

  it('does not count or log a peering with a group out of sight when a line goes', async () => {
    const from = await make('olga', 'Going');
    await ok(201, 'anna', 'post', '/peerings/create', { src_compartment_id: from.id, dst_compartment_id: vault.id });
    const split = await ok(200, 'olga', 'post', `/${from.id}/merge`, { into: lab.id });
    assert.deepStrictEqual(split.dropped_peerings, { count: 0, peers: [] });
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT metadata_json FROM audit_events WHERE event_type = 'COMPARTMENT_MERGE' ORDER BY sequence_num DESC LIMIT 1"
    );
    assert.strictEqual(rows[0].metadata_json.dropped_peerings, 0);
  });

  it('lists the hidden groups on the server and gives one back there', async () => {
    await assert.rejects(hiddenGroups.give(lab.id, 'ben'), /no hidden group/);
    await assert.rejects(hiddenGroups.give(vault.id, 'nobody-at-all'), /nobody has this user name/);
    await assert.rejects(hiddenGroups.give(vault.id, 'zoe'), /not a member/);
    await assert.rejects(hiddenGroups.give(vault.id, 'carl'), /no opening password/);
    await hiddenGroups.give(vault.id, 'nina');
    assert.deepStrictEqual(await openedBy(vault.id), ['anna', 'nina']);

    const found = (await hiddenGroups.list()).find((g) => g.id === vault.id);
    assert.deepStrictEqual(found.people, ['anna', 'nina']);
    assert.strictEqual(found.devices, 2);
    assert.strictEqual(found.organization_id, ORG);

    const script = path.join(__dirname, '../scripts/hidden-groups.js');
    const run = (...args) => promisify(execFile)(process.execPath, [script, ...args], { env: process.env });
    const { stdout } = await run('list');
    assert.ok(stdout.includes(`${vault.id}  "Vault"`) && stdout.includes('"anna", "nina"'), stdout);
    await assert.rejects(run('give', vault.id), (err) => /usage:/.test(err.stderr) && err.code === 1);
  });

  it('keeps a group whose holder is deleted, open to nobody by their password', async () => {
    const rows = async () =>
      (await pool.query('SELECT place FROM hidden_openings WHERE compartment_id = $1', [bensVault.id])).rowCount;
    assert.strictEqual(await rows(), 1);
    await AccountRemoval.deleteAccount('ben', { id: 'olga', username: 'olga' });
    assert.strictEqual(await rows(), 0);
    assert.strictEqual((await rowOf(bensVault.id)).is_hidden, true);
    assert.deepStrictEqual((await hiddenGroups.list()).find((g) => g.id === bensVault.id).people, []);
  });
});
