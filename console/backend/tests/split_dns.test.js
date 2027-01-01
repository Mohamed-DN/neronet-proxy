// Split DNS (ADR 0105): who chooses, what a device is told, which domains are refused, and who reads what.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const NetmapService = require('../services/NetmapService');

const ORG = 'org-default';
const SPLIT = '/api/split-dns';
const HOME = { domains: ['home.example.net'], resolver: '192.168.7.5' };

describe('split DNS', () => {
  let db;
  let pool;
  let app;
  let gateway;
  let laptop;
  let old;
  const as = {};
  const send = (who, method, url, body) => request(app)[method](url).set(as[who]).send(body);
  const choose = (node, body, who = 'admin') => send(who, 'put', `${SPLIT}/devices/${node.id}`, body);
  const mapOf = async (node) => (await NetmapService.buildNetmap(node.id)).self.split_dns;
  const shownOf = (res, node) => res.body.devices.find((d) => d.id === node.id);

  async function enrol(name, ...capabilities) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, capabilities }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET name = $2 WHERE id = $1', [id, name]);
    return { id, credential: res.body.credential };
  }

  const beat = (node, split_dns) =>
    request(app).post('/v4/control/heartbeat').set('Authorization', `Bearer ${node.credential}`).send({
      node_id: node.id,
      endpoints: [],
      active_circuits: 0,
      cpu_usage_pct: 0,
      memory_usage_mb: 0,
      split_dns
    });

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const role of ['admin', 'auditor', 'member']) {
      const id = `split-${role}`;
      await pool.query(
        "INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', 'user', $2)",
        [id, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $1, $2, $3)', [
        id,
        ORG,
        role
      ]);
      const token = await issueConsoleTestToken({ sub: id, id, username: id, role: 'user', organization_id: ORG });
      as[role] = { Authorization: `Bearer ${token}` };
    }
    gateway = await enrol('home', 'split-dns-v1');
    laptop = await enrol('laptop', 'split-dns-v1');
    old = await enrol('old', 'name-filter-v1');
    await pool.query("UPDATE nodes SET profile_gateway_endpoint = 'gw.example.net:51820' WHERE id = ANY($1)", [
      [gateway.id, old.id]
    ]);
  });

  beforeEach(() => pool.query('DELETE FROM split_dns'));

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('is off until an administrator writes a domain, and off again when there is none', async () => {
    assert.strictEqual(await mapOf(gateway), undefined);
    const empty = await send('auditor', 'get', SPLIT);
    assert.strictEqual(empty.status, 200);
    // A laptop answers names for nobody else.
    assert.deepStrictEqual(
      empty.body.devices.map((d) => [d.name, d.ready, d.domains, d.resolver]),
      [
        ['home', true, [], null],
        ['old', false, [], null],
        ['US-East-Relay', false, [], null]
      ]
    );
    const before = await pool.query("SELECT epoch FROM mesh_epochs WHERE name = 'netmap'");
    const res = await choose(gateway, {
      domains: ['https://*.Home.example.net./login', 'internal', 'bücher.example', 'internal'],
      resolver: ' 192.168.7.5 '
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(shownOf(res, gateway).domains, ['home.example.net', 'internal', 'bücher.example']);
    assert.deepStrictEqual(await mapOf(gateway), {
      domains: ['home.example.net', 'internal', 'xn--bcher-kva.example'],
      resolver: '192.168.7.5:53'
    });
    const now = await pool.query("SELECT epoch FROM mesh_epochs WHERE name = 'netmap'");
    assert.ok(Number(now.rows[0].epoch) > Number(before.rows[0].epoch), 'the devices are told');
    assert.strictEqual((await choose(gateway, { domains: [] })).status, 200);
    assert.strictEqual(await mapOf(gateway), undefined);
  });

  it('is chosen by administrators alone, and for gateways and exits alone', async () => {
    assert.strictEqual((await choose(gateway, HOME, 'auditor')).status, 403);
    assert.strictEqual((await choose(gateway, HOME, 'member')).status, 403);
    assert.strictEqual((await send('member', 'get', SPLIT)).status, 403);
    assert.strictEqual((await choose(laptop, HOME)).status, 404);
    const late = await choose(old, HOME);
    assert.deepStrictEqual([late.status, late.body.code], [409, 'device_too_old']);
    assert.strictEqual(await mapOf(old), undefined);
  });

  it('refuses what would send more than the names of a home, or out of it', async () => {
    const refused = async (body, status, code, domain) => {
      const res = await choose(gateway, { ...HOME, ...body });
      assert.deepStrictEqual(
        [res.status, res.body.code, res.body.domain],
        [status, code, domain],
        JSON.stringify(body)
      );
    };
    for (const name of [
      'com',
      'it',
      '.',
      '',
      'local',
      'nas.local',
      'arpa',
      '168.192.in-addr.arpa',
      'd.f.ip6.arpa',
      '192.168.7.5x y'
    ])
      await refused({ domains: ['home.example', name] }, 400, 'not_a_domain', name);
    await refused({ domains: [7] }, 400, 'not_a_domain', '7');
    await refused({ domains: undefined }, 400, 'domain_count');
    await refused({ domains: Array.from({ length: 17 }, (_, i) => `a${i}.example`) }, 400, 'domain_count');
    for (const resolver of ['9.9.9.9', '127.0.0.1', '100.100.100.100', 'adguard.home', undefined])
      await refused({ resolver }, 400, 'not_a_home_address');
    // The names of NeroNet itself: of its gateways, and of the devices.
    await refused({ domains: ['example.net'] }, 409, 'domain_in_use', 'gw.example.net');
    await refused({ domains: ['neronet'] }, 400, 'not_a_domain', 'neronet');
    const { rows } = await pool.query('SELECT search_domain, slug FROM organizations WHERE id = $1', [ORG]);
    const mesh = rows[0].search_domain || `${rows[0].slug}.neronet`;
    await refused({ domains: [mesh] }, 409, 'domain_in_use', mesh);
    for (const domain of ['co.uk', 'com.au']) await refused({ domains: [domain] }, 400, 'not_a_domain', domain);
    assert.strictEqual(await mapOf(gateway), undefined);
    assert.strictEqual((await choose(gateway, { ...HOME, domains: ['home.arpa', 'lan'] })).status, 200);
  });

  it('leaves out a domain below which a name of NeroNet moved later, and says so', async () => {
    const move = (to) => pool.query('UPDATE nodes SET profile_gateway_endpoint = $1 WHERE id = $2', [to, old.id]);
    assert.strictEqual((await choose(gateway, { ...HOME, domains: ['home.example.net', 'internal'] })).status, 200);
    await move('gw.home.example.net:51820');
    assert.deepStrictEqual((await mapOf(gateway)).domains, ['internal']);
    const shown = shownOf(await send('admin', 'get', SPLIT), gateway);
    assert.deepStrictEqual([shown.in_use, shown.domains.length], ['gw.home.example.net', 2]);
    await move('gw.internal:51820');
    await choose(gateway, { ...HOME, domains: ['home.example.net'] });
    await move('gw.home.example.net:51820');
    assert.strictEqual(await mapOf(gateway), undefined);
    await move('gw.example.net:51820');
    assert.deepStrictEqual((await mapOf(gateway)).domains, ['home.example.net']);
    assert.strictEqual(shownOf(await send('admin', 'get', SPLIT), gateway).in_use, null);
  });

  it('shows what the device says, and forgets it with a new choice', async () => {
    await choose(gateway, HOME);
    assert.strictEqual((await beat(gateway, { state: 'silent' })).status, 200);
    assert.strictEqual(shownOf(await send('admin', 'get', SPLIT), gateway).state, 'silent');
    assert.strictEqual((await beat(gateway, { state: 'asleep' })).status, 400);
    const again = await choose(gateway, { ...HOME, resolver: '192.168.7.6:5353' });
    assert.deepStrictEqual(
      [shownOf(again, gateway).state, shownOf(again, gateway).resolver],
      [null, '192.168.7.6:5353']
    );
  });

  it('tells a person which domains a home answers for them, whatever their exit', async () => {
    await choose(gateway, { ...HOME, domains: ['home.example.net', 'lan'] });
    await pool.query(
      `INSERT INTO nodes (id, user_id, name, public_key, role, organization_id, overlay_ipv4, overlay_ipv6, device_kind, gateway_node_id, exit_node_id)
       VALUES ('split-phone', 'split-member', 'phone', $1, 'CLIENT_ORIGIN', $2, '100.91.0.19', 'fd91::19', 'profile', $3, $4)`,
      [crypto.randomBytes(32).toString('hex'), ORG, gateway.id, laptop.id]
    );
    const mine = async (who) => (await send(who, 'get', '/api/name-filter/mine')).body;
    assert.deepStrictEqual(
      [await mine('member'), await mine('admin')],
      [
        { devices: [], domains: ['home.example.net', 'lan'] },
        { devices: [], domains: [] }
      ]
    );
  });

  it('is written in the activity log with what was before', async () => {
    await choose(gateway, HOME);
    await choose(gateway, { domains: [] });
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT metadata_json, message FROM audit_events WHERE event_type = 'SPLIT_DNS_CHANGED' ORDER BY created_at DESC, id DESC LIMIT 1"
    );
    assert.strictEqual(rows[0].message, 'home asks no resolver of its home any more');
    const said = typeof rows[0].metadata_json === 'string' ? JSON.parse(rows[0].metadata_json) : rows[0].metadata_json;
    assert.deepStrictEqual(said.before, { domains: ['home.example.net'], resolver: '192.168.7.5:53' });
  });
});
