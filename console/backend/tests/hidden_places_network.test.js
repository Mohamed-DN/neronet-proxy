// Hidden groups (ADR 0098) on the pages about the network: decoys, storage, the name filter, own devices, the door,
// links and home networks. A session whose opening password does not open a group is answered as an ordinary one.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const DoorPages = require('../services/DoorPages');
const WholeNetwork = require('../services/WholeNetwork');

const ORG = 'org-places';
const PASSWORD = 'a password of the administrator';
const ADDRESS = { open: '100.64.70.1', second: '100.64.70.2', secret: '100.64.70.3', exit: '100.64.70.4' };
const idOf = (name) => `node-places-${name}`;
const HIDDEN = ['secret', 'exit'];

describe('a hidden group that one opening password opens and another does not', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const sight = {};

  const call = (who, method, url, body) =>
    request(app)[method](`/api${url}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  /** The same request from the session that opens nothing and from an ordinary one, which get the same answer. */
  async function ordinary(method, url, body) {
    const [plain, other] = [await call('plain', method, url, body), await call('other', method, url, body)];
    assert.deepStrictEqual([other.status, other.body], [plain.status, plain.body], `${method} ${url}`);
    assert.ok(!HIDDEN.some((name) => JSON.stringify(other.body).includes(idOf(name))), `${method} ${url}`);
    return other;
  }
  const mine = async (method, url, body, status = 200) => {
    const res = await call('mine', method, url, body);
    assert.strictEqual(res.status, status, `${method} ${url}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const rows = async (sql, values) => (await pool.query(sql, values)).rows;

  before(async () => {
    db = await setupTestDatabase('hidden_places_network');
    ({ pool } = db);
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'P', 'places', 'deny')`, [
      ORG
    ]);
    const hash = await bcrypt.hash(PASSWORD, 4);
    for (const name of ['mine', 'other']) {
      const id = `usr-places-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, $2, 'user', $3)`,
        [id, hash, ORG]
      );
      await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, 'admin')`, [
        `mem-${id}`,
        id,
        ORG
      ]);
    }
    const session = (name, more = {}) => {
      const id = `usr-places-${name}`;
      return issueConsoleTestToken({ sub: id, id, username: id, role: 'user', organization_id: ORG, ...more });
    };
    // Opened before the group exists, so its password opens nothing.
    as.other = await session('other', { compartment_access: 'root' });
    as.plain = await session('other');
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-places', $1, 'V', 'v', TRUE)`,
      [ORG]
    );
    as.mine = await session('mine', { compartment_access: 'root' });
    for (const name of ['mine', 'other']) {
      [{ hidden_place: sight[name] }] = await rows('SELECT hidden_place FROM users WHERE id = $1', [
        `usr-places-${name}`
      ]);
    }
    for (const [name, address] of Object.entries(ADDRESS)) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy,
                            node_capabilities, compartment_id, person_user_id, person_source, lan_whole, lan_networks)
         VALUES ($1, $2, 'usr-places-mine', $3, $4, $13, $5, $6, TRUE, $7, $8, $9, $10, $11, $12)`,
        [
          idOf(name),
          ORG,
          name,
          address,
          crypto.randomBytes(32).toString('hex'),
          name === 'exit' ? 'EXIT_BRIDGE' : 'CLIENT_ORIGIN',
          ['decoy-v1', 'https-door-v1', 'web-entrance-v1', 'name-filter-v1', 'lan-network-v1', 'storage-alerts-v1'],
          HIDDEN.includes(name) ? 'cmp-places' : null,
          name === 'exit' ? null : 'usr-places-mine',
          name === 'exit' ? null : 'declared',
          name === 'secret',
          name === 'secret' ? ['192.168.7.0/24'] : [],
          `fd00:70::${address.split('.').pop()}`
        ]
      );
    }
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('keeps its decoys and what tried them', async () => {
    const decoys = {};
    for (const name of ['open', 'secret']) {
      decoys[name] = (await mine('post', '/decoys', { node_id: idOf(name), kind: 'files' }, 201)).decoy.id;
    }
    const touch = (id, name, address = ADDRESS.second) =>
      pool.query(
        `INSERT INTO decoy_touches (id, decoy_id, source_node_id, source_name, source_address, last_address, opened,
                                    spoke, first_at, last_at)
         VALUES ($1, $2, $3, 'second', $4, $4, 1, 1, NOW(), NOW())`,
        [id, decoys[name], idOf('second'), address]
      );
    await touch('dct-places-open', 'open');
    await touch('dct-places-secret', 'secret');

    const seen = await ordinary('get', '/decoys');
    assert.deepStrictEqual(
      seen.body.touches.map((t) => t.id),
      ['dct-places-open']
    );
    assert.strictEqual(seen.body.decoys.length, 1);
    const all = await mine('get', '/decoys');
    assert.deepStrictEqual([all.decoys.length, all.touches.length, all.devices.length], [2, 2, 4]);

    const placed = await ordinary('post', '/decoys', { node_id: idOf('secret'), kind: 'ssh' });
    assert.strictEqual(placed.status, 404);
    assert.strictEqual((await ordinary('delete', `/decoys/${decoys.secret}`)).status, 404);
    assert.strictEqual((await ordinary('post', '/decoys/touches/dct-places-secret/review', {})).status, 404);

    // A device marked as expected takes its other attempts along, but none that the reader does not see.
    const res = await call('other', 'post', '/decoys/touches/dct-places-open/review', { expected: true });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const waiting = () => rows('SELECT id FROM decoy_touches WHERE reviewed_at IS NULL ORDER BY id');
    assert.deepStrictEqual(await waiting(), [{ id: 'dct-places-secret' }]);
    await touch('dct-places-again', 'open', '100.64.70.99');
    await mine('post', '/decoys/touches/dct-places-again/review', { expected: true });
    assert.deepStrictEqual(await waiting(), []);

    await pool.query("INSERT INTO decoy_expected (node_id, created_by) VALUES ($1, 'usr-places-mine')", [
      idOf('secret')
    ]);
    assert.strictEqual((await ordinary('delete', `/decoys/expected/${idOf('secret')}`)).status, 404);
    await mine('delete', `/decoys/expected/${idOf('secret')}`);
    await mine('delete', `/decoys/${decoys.secret}`);
  });

  it('keeps the storage servers on its devices', async () => {
    for (const name of ['open', 'secret']) {
      await pool.query(
        `INSERT INTO storage_servers (node_id, server, heard_at, open, stopped) VALUES ($1, $2, NOW(), '[]', FALSE)`,
        [idOf(name), `server-on-${name}`]
      );
    }
    const names = (body) => body.servers.map((s) => s.device_name);
    assert.deepStrictEqual(names((await ordinary('get', '/storage')).body), ['open']);
    assert.deepStrictEqual(names(await mine('get', '/storage')), ['open', 'secret']);
  });

  it('keeps its gateways and exits out of the name filter', async () => {
    assert.deepStrictEqual((await ordinary('get', '/name-filter')).body.devices, []);
    const refused = await ordinary('put', `/name-filter/devices/${idOf('exit')}`, { mode: 'lists' });
    assert.strictEqual(refused.status, 404);
    assert.deepStrictEqual(
      (await mine('get', '/name-filter')).devices.map((d) => d.name),
      ['exit']
    );
    await mine('put', `/name-filter/devices/${idOf('exit')}`, { mode: 'lists' });
    assert.strictEqual((await rows('SELECT 1 FROM name_filters WHERE node_id = $1', [idOf('exit')])).length, 1);
  });

  const own = (names, mode = 'admin') => ({ mode, devices: names.map(idOf) });
  const listed = (body) => body.devices.map((d) => d.name).sort();
  const pairs = (body) => body.changes.map((c) => `${c.source.name}>${c.destination.name}`).sort();

  it('keeps its devices out of the devices of one person, and out of what a change shows', async () => {
    assert.deepStrictEqual(listed((await ordinary('get', '/acl/own-devices')).body), ['open', 'second']);
    const impact = await ordinary('post', '/acl/own-devices/impact', own(['open', 'second']));
    assert.strictEqual(impact.status, 200);
    assert.strictEqual(impact.body.devices, 2);
    assert.deepStrictEqual(pairs(impact.body), ['open>second', 'second>open']);
    for (const method of ['post', 'put']) {
      const url = method === 'post' ? '/acl/own-devices/impact' : '/acl/own-devices';
      const res = await ordinary(method, url, own(['open', 'secret']));
      assert.deepStrictEqual([res.status, res.body.code], [400, 'no_such_device']);
    }
  });

  it('lets who has it see and confirm its devices', async () => {
    assert.deepStrictEqual(listed(await mine('get', '/acl/own-devices')), ['open', 'second', 'secret']);
    await mine('put', '/acl/own-devices', own(['open', 'secret']));
    const confirmed = async () =>
      (await rows('SELECT node_id FROM own_devices ORDER BY node_id')).map((r) => r.node_id);
    assert.deepStrictEqual(await confirmed(), [idOf('open'), idOf('secret')]);
    // Neither choosing without it nor turning it off takes back what the reader does not see.
    for (const asked of [own(['open']), own([], 'off')]) {
      assert.strictEqual((await call('other', 'put', '/acl/own-devices', asked)).status, 200);
      assert.ok((await confirmed()).includes(idOf('secret')));
    }
  });

  it('counts its devices in what a change shows to who has it', async () => {
    const impact = await mine('post', '/acl/own-devices/impact', own(['open', 'secret']));
    assert.strictEqual(impact.devices, 4);
  });

  it('does not say whose home network it is', async () => {
    await pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, lan_network, mapped_network)
       VALUES ('svc-places-home', $1, $2, 'Cellar', 'network', 'ALL', '192.168.7.0/24', '100.112.7.0/24')`,
      [ORG, idOf('secret')]
    );
    await pool.query('INSERT INTO service_carriers (service_id, node_id) VALUES ($1, $2)', [
      'svc-places-home',
      idOf('secret')
    ]);
    const [there, nowhere] = ['100.112.7.5', '100.119.7.5'];
    const say = (destination, reader) =>
      WholeNetwork.simulate({
        organizationId: ORG,
        source: ADDRESS.open,
        destination,
        protocol: 'TCP',
        port: 443,
        sight: reader
      });
    for (const reader of ['standard', sight.other]) {
      assert.deepStrictEqual(await say(there, reader), await say(nowhere, reader));
      assert.strictEqual(await WholeNetwork.standsForHome(ORG, there, reader), false);
    }
    assert.match((await say(there, sight.mine)).reason, /Cellar/);
    assert.strictEqual(await WholeNetwork.standsForHome(ORG, there, sight.mine), true);
  });

  it('keeps the door on one of its devices unnamed', async () => {
    await pool.query('UPDATE organizations SET door_node_id = $2 WHERE id = $1', [ORG, idOf('secret')]);
    const said = (await ordinary('get', '/services/door')).body;
    assert.deepStrictEqual([said.node_id, said.hidden], [null, true]);
    assert.deepStrictEqual(listed(said), ['open', 'second']);
    await assert.rejects(DoorPages.chooseDoor(ORG, idOf('secret'), { sight: sight.other }), { code: 'not_a_door' });
    const all = await mine('get', '/services/door');
    assert.deepStrictEqual([all.name, all.hidden], ['secret', false]);
    await DoorPages.chooseDoor(ORG, idOf('secret'), { sight: sight.mine });
    await pool.query('UPDATE organizations SET door_node_id = NULL WHERE id = $1', [ORG]);
  });

  it('keeps the entrance for links on one of its devices unnamed', async () => {
    await pool.query('UPDATE organizations SET entrance_node_id = $2 WHERE id = $1', [ORG, idOf('secret')]);
    const said = (await ordinary('get', '/links')).body;
    assert.deepStrictEqual(said.entrance, { node_id: null, name: null, online: null, hidden: true });
    assert.deepStrictEqual(listed({ devices: said.can_be_entrance }), ['open', 'second']);
    const all = await mine('get', '/links');
    assert.strictEqual(all.entrance.name, 'secret');
    assert.deepStrictEqual(listed({ devices: all.can_be_entrance }), ['exit', 'open', 'second', 'secret']);

    await pool.query('UPDATE organizations SET entrance_node_id = NULL WHERE id = $1', [ORG]);
    const wanted = { node_id: idOf('secret'), password: PASSWORD };
    const refused = await ordinary('put', '/links/entrance', wanted);
    assert.deepStrictEqual([refused.status, refused.body.code], [409, 'not_an_entrance']);
    await mine('put', '/links/entrance', wanted);
  });
});
