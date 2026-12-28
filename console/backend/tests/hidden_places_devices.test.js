// The pages of devices, their gateways and exits, and hidden groups (ADR 0098): what a session cannot see answers like
// what is not there, to the owner of the device too.
const { describe, it, before, after } = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { seedHiddenTier, tokenFor, USERS, NODES, ORG_A, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');
const { createApp } = require('../server');
const { openTo } = require('../services/HiddenGroups');
const AppAuthService = require('../services/AppAuthService');
const CircuitEngine = require('../modules/onion/CircuitEngine');
const { settleAuditWrites } = require('../utils/audit');
const { NOT_FREE } = require('../utils/deviceName');

const GATE = 'node-dev-gate';
const DARK_GATE = 'node-dev-dark-gate';
const PHONE = 'node-dev-phone';
const DARK_PHONE = 'node-dev-dark-phone';
const UNKNOWN = 'node-dev-nobody';

process.env.NERONET_WSS_PATH_PREFIX = crypto.randomBytes(24).toString('hex');
process.env.NERONET_WSS_PUBLIC_URL = 'wss://vpn.example.com';

describe('Devices of hidden groups', () => {
  let db;
  let app;
  let n = 0;
  const token = {};
  const query = (text, params) => db.pool.query(text, params);
  const call = async (who, method, path, body) => {
    const sent = request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token[who]}`);
    const { status, body: said } = await (body === undefined ? sent : sent.send(body));
    return { status, body: said };
  };
  const add = (
    id,
    { group = null, role = 'CLIENT_ORIGIN', kind = 'mesh', gateway = null, by = null, method = 'wireguard' } = {}
  ) =>
    query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6, role,
                          is_healthy, is_quarantined, country_code, asn, device_kind, profile_gateway_endpoint,
                          gateway_node_id, access_method)
       VALUES ($1, $2, $3, $4, $1, $5, $6, $7, $8, TRUE, FALSE, 'US', $9, $10, $11, $12, $13)`,
      [
        id,
        USERS.admin.id,
        ORG_A,
        group,
        String(50 + ++n).repeat(32),
        `100.64.77.${40 + n}`,
        `fd7a:115c:a1e0::80:${n}`,
        role,
        1000 + n,
        kind,
        gateway,
        by,
        method
      ]
    );

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await query('DELETE FROM nodes');
    await seedHiddenTier(db.pool);
    token.holder = await tokenFor(USERS.rootOwner);
    // They are the owner of every device below.
    token.nothing = await tokenFor(USERS.rootAdmin);
    token.plain = await tokenFor(USERS.admin);
    await query('DELETE FROM hidden_openings');
    const { rows } = await query('SELECT hidden_place FROM users WHERE id = $1', [USERS.owner.id]);
    await openTo(db.pool, HIDDEN_COMPARTMENT, rows[0].hidden_place);
    await add(GATE, { role: 'EXIT_BRIDGE', gateway: 'gate.test:51820' });
    await add(DARK_GATE, { group: HIDDEN_COMPARTMENT, role: 'EXIT_BRIDGE', gateway: 'dark.test:51820' });
    await query('UPDATE nodes SET is_default_profile_gateway = TRUE WHERE id = $1', [GATE]);
    await query("UPDATE organizations SET allowed_access_methods = '{wireguard,wireguard-wss}' WHERE id = $1", [ORG_A]);
    await add(PHONE, { kind: 'profile', by: GATE, method: 'wireguard' });
    await add(DARK_PHONE, { group: HIDDEN_COMPARTMENT, kind: 'profile', by: GATE, method: 'wireguard' });
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('lists the gateways and exits that a session sees, and counts the devices that it sees', async () => {
    const seen = async (who) => {
      const { gateways } = (await call(who, 'get', '/devices/gateways')).body;
      const { exits } = (await call(who, 'get', '/devices/exits')).body;
      return [gateways.map((g) => [g.node_id, g.devices]), exits.map((e) => e.node_id)];
    };
    assert.deepEqual(await seen('holder'), [
      [
        [GATE, 2],
        [DARK_GATE, 0]
      ],
      [DARK_GATE, GATE]
    ]);
    const plain = [[[GATE, 1]], [GATE]];
    assert.deepEqual(await seen('plain'), plain);
    assert.deepEqual(await seen('nothing'), plain);
  });

  it('answers for a hidden device by its id as for one that is not there, to its owner too', async () => {
    const asks = [
      ['put', (id) => `/devices/${id}/gateway`, { gateway_node_id: GATE }],
      ['put', (id) => `/devices/${id}/exit`, { exit_node_id: GATE }],
      ['put', (id) => `/devices/${id}/only-me`, { only_me: true }],
      ['get', (id) => `/configs/wireguard/${id}`],
      ['get', (id) => `/configs/noise/${id}`],
      ['get', (id) => `/connection-order/devices/${id}`],
      ['put', (id) => `/connection-order/devices/${id}`, { order: null }],
      ['post', () => '/connection-order/preview', (id) => ({ scope: 'device', id, settings: { order: null } })]
    ];
    const gateways = [
      ['put', () => '/devices/gateway', (id) => ({ node_id: id, endpoint: 'new.test:51820' })],
      ['put', (id) => `/devices/gateways/${id}/default`, {}],
      ['delete', (id) => `/devices/gateways/${id}`],
      ['get', (id) => `/devices/profile/methods?gateway_node_id=${id}`],
      ['put', () => `/devices/${PHONE}/gateway`, (id) => ({ gateway_node_id: id })],
      ['put', () => `/devices/${PHONE}/exit`, (id) => ({ exit_node_id: id })]
    ];
    const without = ({ status, body }, id) => ({ status, body: JSON.stringify(body).replaceAll(id, 'ID') });
    for (const [list, hidden, visible] of [
      [asks, DARK_PHONE, PHONE],
      [gateways, DARK_GATE, null]
    ]) {
      for (const [method, path, body] of list) {
        const ask = async (who, id) =>
          without(await call(who, method, path(id), typeof body === 'function' ? body(id) : body), id);
        const what = `${method} ${path('')}`;
        const nobody = await ask('plain', UNKNOWN);
        assert.equal(nobody.status, 404, `${what} ${nobody.body}`);
        for (const who of ['plain', 'nothing']) assert.deepEqual(await ask(who, hidden), nobody, `${who}: ${what}`);
        if (visible) assert.notDeepEqual(await ask('plain', visible), nobody, `the visible one: ${what}`);
      }
    }
    const { rows } = await query('SELECT id FROM nodes WHERE profile_gateway_endpoint IS NOT NULL ORDER BY id');
    assert.deepEqual(
      rows.map((r) => r.id),
      [DARK_GATE, GATE],
      'and nothing was changed'
    );
  });

  it('works on a hidden device for who has its group open', async () => {
    const ok = async (...ask) => assert.equal((await call('holder', ...ask)).status, 200, ask.join(' '));
    await ok('get', `/connection-order/devices/${DARK_PHONE}`);
    await ok('put', `/devices/${DARK_PHONE}/exit`, { exit_node_id: DARK_GATE });
    await ok('put', `/devices/${DARK_PHONE}/gateway`, { gateway_node_id: DARK_GATE });
    await ok('put', `/devices/${DARK_PHONE}/gateway`, { gateway_node_id: GATE });
  });

  it('answers for the ways of connecting of a hidden group as for a group that is not there', async () => {
    for (const who of ['plain', 'nothing']) {
      for (const [method, body] of [['get'], ['put', { order: null }]]) {
        const line = (id) => call(who, method, `/connection-order/lines/${id}`, body);
        assert.equal((await line('cmp-nowhere')).status, 404);
        assert.deepEqual(await line(HIDDEN_COMPARTMENT), await line('cmp-nowhere'));
      }
    }
    assert.equal((await call('holder', 'get', `/connection-order/lines/${HIDDEN_COMPARTMENT}`)).status, 200);
  });

  it('names and counts only the devices that a session sees when a way of connecting is taken away', async () => {
    await query("UPDATE nodes SET access_method = 'wireguard-wss' WHERE id = ANY($1)", [[PHONE, DARK_PHONE]]);
    const plan = async (who) => {
      const { body } = await call(who, 'post', `/organizations/${ORG_A}/access-methods/preview`, {
        wireguard_wss: false,
        amneziawg: false
      });
      return [...body.strands, ...body.reimport].map((d) => d.id).sort();
    };
    assert.deepEqual(await plan('holder'), [DARK_PHONE, PHONE].sort());
    assert.deepEqual(await plan('plain'), [PHONE]);
    assert.deepEqual(await plan('nothing'), [PHONE]);
  });

  it('gives an app the devices and exits outside hidden groups, and leaves it the exit it has', async () => {
    const session = { userId: USERS.admin.id, organizationId: ORG_A, nodeId: PHONE };
    const own = (await AppAuthService.ownDevices(session)).devices.map((d) => d.id || d.node_id).sort();
    assert.deepEqual(own, [GATE, PHONE]);
    const state = async () => {
      const { exits, selected } = await AppAuthService.listExits(session);
      return [exits.map((e) => e.node_id), selected?.node_id];
    };
    await query('UPDATE nodes SET exit_node_id = NULL WHERE id = $1', [PHONE]);
    assert.deepEqual(await state(), [[GATE], undefined]);
    await assert.rejects(AppAuthService.setExit(session, { node_id: DARK_GATE }), { code: 'no_such_exit' });
    // Without it on the list the app would turn the exit off, and the traffic would go out in the open.
    await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [PHONE, DARK_GATE]);
    assert.deepEqual(await state(), [[DARK_GATE, GATE], DARK_GATE]);
  });

  it('builds no circuit over a hidden relay, and says the same as when there is none', async () => {
    const build = () =>
      CircuitEngine.buildCircuit({ requesterNodeId: NODES.v2.id, organizationId: ORG_A, targetCountry: 'US' }).then(
        (circuit) => circuit.hops.map((h) => h.node_id),
        (err) => [err.status, err.message]
      );
    await add('node-dev-relay', { role: 'RELAY' });
    const withHidden = await build();
    const { rows } = await query('SELECT * FROM nodes WHERE id = $1', [DARK_GATE]);
    await query("UPDATE nodes SET role = 'CLIENT_ORIGIN' WHERE id = $1", [DARK_GATE]);
    assert.deepEqual(withHidden, await build());
    assert.equal(withHidden[0], 503, 'too few that it may know of');
    await query('UPDATE nodes SET role = $2 WHERE id = $1', [DARK_GATE, rows[0].role]);
    await add('node-dev-relay-2', { role: 'EXIT_BRIDGE' });
    for (let i = 0; i < 10; i++) assert.ok(!(await build()).includes(DARK_GATE));
  });

  it('refuses a name with the same words whatever has it', async () => {
    const rename = async (name) => call('plain', 'put', `/nodes/${NODES.v2.id}`, { name });
    const taken = await rename(NODES.v1.id);
    assert.deepEqual(taken, { status: 409, body: { error: NOT_FREE, code: 'name_in_use' } });
    assert.deepEqual(await rename(NODES.h1.id), taken);
    assert.deepEqual(await rename('wpad'), taken, 'one that computers look for');

    const service = (dns_label) =>
      call('plain', 'post', '/services', { name: 'Files', kind: 'web', port: 8080, node_id: NODES.v2.id, dns_label });
    const other = await service(NODES.v1.id);
    assert.deepEqual([other.status, other.body.code, other.body.error], [409, 'dns_name_in_use', NOT_FREE]);
    await query(
      `INSERT INTO resting_service_names (organization_id, dns_label, node_id, protocol, port, until)
       VALUES ($1, 'resting', $2, 'TCP', 1, NOW() + INTERVAL '1 day')`,
      [ORG_A, NODES.h1.id]
    );
    for (const name of [NODES.h1.id, 'wpad', 'resting']) assert.deepEqual(await service(name), other, name);
  });
});
