const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const KeyRotation = require('../services/KeyRotation');
const SignedDeviceList = require('../services/SignedDeviceList');
const { EVERYTHING } = require('../services/HiddenGroups');

/** ADR 0047: the control plane keeps the owner's list and passes it on; it exports what the owner signs. */
describe('Signed device list', () => {
  let helper;
  let pool;
  let app;
  let admin;
  let member;
  const PATH = '/api/organizations/org-default/device-list';

  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);

  async function join(capabilities = []) {
    const key = nodeKey();
    const body = {
      public_key_hex: key,
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: true, capabilities }
    };
    const res = await register(app, body, { token: FLEET_TOKEN });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { id: res.body.assigned_node_id, key, credential: res.body.credential, ip: res.body.overlay_ipv4 };
  }
  const netmap = async (node) =>
    (await as(node.credential, 'post', '/v4/control/netmap', { node_id: node.id, version: 0 })).body;

  const bundle = (list, change = {}) =>
    JSON.stringify({
      context: 'neronet/membership/v1',
      payload: Buffer.from(JSON.stringify({ organization: 'org-default', serial: 1, devices: [], ...list })).toString(
        'base64'
      ),
      signatures: [{ alg: 'ed25519', key_id: 'x', sig: 'AA==' }],
      ...change
    });

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    admin = await issueConsoleTestToken(
      { id: 'usr-admin', username: 'admin', role: 'super-admin' },
      { expiresIn: '15m' }
    );
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-dl', 'usr-dl', 'dl@example.test', 'x', 'user', 'org-default')`
    );
    member = await issueConsoleTestToken(
      { id: 'usr-dl', username: 'usr-dl', role: 'user', organization_id: 'org-default' },
      { expiresIn: '15m' }
    );
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  it('exports what the owner has to know about each device, and no secret', async () => {
    await pool.query("DELETE FROM nodes WHERE organization_id = 'org-default'");
    const server = await join();
    const exit = await join();
    const phone = await join();
    const waiting = await join();
    const uuid = '0B5AB2A5-6d5a-4c39-8c1b-1f8f2a5c0d11';
    await pool.query(
      "UPDATE nodes SET role = 'EXIT_BRIDGE', profile_gateway_endpoint = 'gw.test:51820' WHERE id = $1",
      [exit.id]
    );
    await pool.query(
      `UPDATE nodes SET device_kind = 'profile', access_method = 'vless-reality', vless_uuid = $2, preshared_key = 'c2VjcmV0' WHERE id = $1`,
      [phone.id, uuid]
    );
    await pool.query("UPDATE nodes SET admission_hold = 'pending_approval' WHERE id = $1", [waiting.id]);
    await pool.query(
      `INSERT INTO network_routes (id, network_id, network_cidr, routing_peers, enabled)
       VALUES ('route-dl', 'net-dl', '10.1.2.3/16', $1, TRUE)`,
      [JSON.stringify([{ node_id: server.id, priority: 1 }])]
    );

    const res = await as(admin, 'get', PATH);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.bundle, '');
    const byId = Object.fromEntries(res.body.devices.map((d) => [d.node_id, d]));
    const own = (n) => ({ public_key_hex: n.key, v4: `${n.ip}/32` });
    for (const n of [server, exit, phone, waiting]) {
      const d = byId[n.id];
      assert.deepStrictEqual({ public_key_hex: d.public_key_hex, v4: d.addresses[0] }, own(n));
      assert.match(d.addresses[1], /\/128$/);
    }
    const traits = (n) => {
      const { node_id: _i, name: _n, public_key_hex: _k, addresses: _a, ...rest } = byId[n.id];
      return rest;
    };
    assert.deepStrictEqual(traits(server), { routes: ['10.1.0.0/16'] });
    assert.deepStrictEqual(traits(exit), { exit: true, gateway: true });
    assert.deepStrictEqual(traits(phone), {
      profile: true,
      // The same value as membership.VLESSHash in Go (TestVLESSHashIsTheConsoles).
      vless_sha256: '1e9ae5ebbd8722fdfb7fab756620d9c2a85004161651124711997bfad510f771'
    });
    assert.deepStrictEqual(traits(waiting), { held: true });
    assert.ok(!JSON.stringify(res.body).toLowerCase().includes(uuid.toLowerCase()));
    assert.ok(!JSON.stringify(res.body).includes('c2VjcmV0'));
  });

  it('keeps the newest list and refuses what no node would take', async () => {
    const put = (body, who = admin) => as(who, 'put', PATH, body);
    const refusals = {
      invalid_list: [
        {},
        { bundle: 'x' },
        { bundle: bundle({}, { context: 'neronet/release-manifest/v1' }) },
        { bundle: bundle({}, { signatures: [] }) },
        { bundle: bundle({ serial: 0 }) }
      ],
      other_organization: [{ bundle: bundle({ organization: 'org-b' }) }]
    };
    for (const [code, bodies] of Object.entries(refusals)) {
      for (const body of bodies) assert.strictEqual((await put(body)).body.code, code, JSON.stringify(body));
    }
    assert.strictEqual((await put({ bundle: bundle({}) }, member)).status, 403);
    assert.strictEqual((await as(member, 'get', PATH)).status, 403);

    const five = bundle({ serial: 5 });
    assert.strictEqual((await put({ bundle: five })).status, 200);
    assert.strictEqual((await put({ bundle: five })).status, 200, 'the same list once more');
    for (const serial of [4, 5])
      assert.strictEqual(
        (await put({ bundle: bundle({ serial, devices: [{ node_id: 'x' }] }) })).body.code,
        'older_list'
      );
    const { bundle: list, serial, signed_by: keys } = (await as(admin, 'get', PATH)).body;
    assert.deepStrictEqual({ list, serial, keys }, { list: '', serial: 5, keys: ['x'] }, 'told, not shown');
    assert.strictEqual((await SignedDeviceList.exportFor('org-default', EVERYTHING)).bundle, five, 'byte for byte');
  });

  it('says which devices the list does not have as they are', async () => {
    const before = (await as(admin, 'get', PATH)).body;
    const all = before.devices.filter((d) => !d.held).map(({ held, ...d }) => d);
    const [first, second, ...rest] = all;
    const gone = await join();
    await pool.query('DELETE FROM nodes WHERE id = $1', [gone.id]);
    const signed = [
      ...rest,
      { ...first, addresses: ['100.64.200.200/32'] },
      { node_id: gone.id, name: 'old phone' },
      // Not a device that was ever here, as far as this server knows.
      { node_id: 'unknown', name: 'something else' }
    ];
    assert.strictEqual(
      (await as(admin, 'put', PATH, { bundle: bundle({ serial: 5.5e3, devices: signed }) })).status,
      200
    );
    const { waiting } = (await as(admin, 'get', PATH)).body;
    const name = (d) => d.name || d.node_id;
    assert.deepStrictEqual(waiting, { new: [name(second)], changed: [name(first)], removed: ['old phone'] });
    const whole = await SignedDeviceList.exportFor('org-default', EVERYTHING);
    assert.deepStrictEqual(whole.waiting.removed, ['old phone', 'something else']);
    assert.strictEqual((await as(admin, 'delete', PATH)).status, 204);
    assert.strictEqual((await as(admin, 'get', PATH)).body.waiting, null);
  });

  it('sends it, unchanged, to the nodes that ask for it', async () => {
    const plain = await join();
    const checking = await join([SignedDeviceList.CAPABILITY]);
    const before = (await netmap(checking)).version;
    const six = bundle({ serial: 6 });
    assert.strictEqual((await as(admin, 'put', PATH, { bundle: six })).status, 200);
    const got = await netmap(checking);
    assert.strictEqual(got.membership_list, six);
    assert.ok(Number(got.version) > Number(before), 'nodes must be told to fetch again');
    assert.strictEqual((await netmap(plain)).membership_list, undefined);
    const { checked_by: names, devices } = (await as(admin, 'get', PATH)).body;
    assert.deepStrictEqual(names, [devices.find((d) => d.node_id === checking.id).name]);
  });

  it('does not let a new key drop a listed device by surprise', async () => {
    const node = await join([KeyRotation.CAPABILITY]);
    await pool.query(
      "UPDATE organizations SET device_key_rotation_days = 30, device_key_rotation_since = NOW() - INTERVAL '9 days' WHERE id = 'org-default'"
    );
    await pool.query("UPDATE nodes SET created_at = NOW() - INTERVAL '99 days' WHERE id = $1", [node.id]);
    const asked = async () =>
      (await as(node.credential, 'post', '/v4/control/heartbeat', { node_id: node.id })).body.rotate_key;
    assert.strictEqual(await asked(), undefined);
    const rotate = (body) => as(admin, 'post', `/api/nodes/${node.id}/rotate-key`, body);
    assert.strictEqual((await rotate({})).body.code, 'signed_list_in_use');
    assert.strictEqual((await rotate({ sign_again: true })).status, 202);
    assert.strictEqual(await asked(), true);
    await pool.query('UPDATE nodes SET key_rotation_requested_at = NULL WHERE id = $1', [node.id]);

    assert.strictEqual((await as(admin, 'delete', PATH)).status, 204);
    assert.strictEqual((await as(admin, 'delete', PATH)).status, 404);
    assert.strictEqual(await asked(), undefined, 'nodes that check a list keep the one they have');
    assert.strictEqual((await rotate({})).body.code, 'signed_list_in_use');
    await pool.query("UPDATE nodes SET node_capabilities = array_remove(node_capabilities, 'signed-membership-v1')");
    assert.strictEqual(await asked(), true, 'with no list anywhere the age counts again');
  });
});
