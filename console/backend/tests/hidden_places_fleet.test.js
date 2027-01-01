// What the fleet's pages, the rules and the stream tell of hidden groups (ADR 0098): a group is there for the sessions it
// is open to, and every other session, opened or not, gets the answers of an ordinary one.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { WebSocket } = require('ws');
const { setupTestDatabase } = require('./helpers/db');
const { seedHiddenTier, tokenFor, USERS, NODES, ORG_A, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');
const valkey = require('../db/valkey');
const { createApp } = require('../server');
const { openTo } = require('../services/HiddenGroups');
const { settleAuditWrites } = require('../utils/audit');
const { broadcastNodeEvent, initTopologySync } = require('../services/TopologySync');
const { initTopologyWebSocket, closeTopologyWebSocket, isVisibleTo } = require('../ws/topologyServer');
const { resolveAccessToken } = require('../services/SessionAuthority');
const AclPolicyGuard = require('../services/AclPolicyGuard');

const OTHER_GROUP = 'cmp-sec-other';
const H2 = { id: 'node-sec-h2', vip: '100.64.77.10', user: 'usr-sec-owner' };
const K1 = { id: 'node-sec-k1', vip: '100.64.77.11', user: 'usr-sec-netadmin' };
const UNUSED = { id: 'node-sec-nobody', vip: '100.64.77.200' };

describe('Hidden groups belong to the passwords they are open to', () => {
  let db;
  let app;
  let server;
  let endpoint;
  // holder: the hidden group of h1 and h2 is open to them. other: another hidden group, that of k1, is. nothing: opened
  // session of a password that opens no group. plain: the ordinary session of that same account.
  const token = {};
  const user = {};
  const sockets = new Set();
  const heard = [];

  const call = (who, method, path, body) => {
    const sent = request(app)[method](path).set('Authorization', `Bearer ${token[who]}`);
    return body === undefined ? sent : sent.send(body);
  };
  const answer = async (who, method, path, body) => {
    const { status, body: said } = await call(who, method, path, body);
    return { status, body: said };
  };
  const pool = () => db.pool;
  const node = async ({ id, vip, user: owner }, group, key) =>
    pool().query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6,
                          role, is_healthy, is_quarantined, country_code)
       VALUES ($1, $2, $3, $4, $1, $5, $6, $7, 'CLIENT_ORIGIN', TRUE, FALSE, 'CH')`,
      [id, owner, ORG_A, group, key.repeat(64), vip, `fd7a:115c:a1e0::77:${key}`]
    );
  const placeOf = async (id) =>
    (await pool().query('SELECT hidden_place FROM users WHERE id = $1', [id])).rows[0].hidden_place;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await pool().query('DELETE FROM nodes');
    await seedHiddenTier(pool());
    await pool().query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, 'Other', 'other', '100.64.98.0/24', TRUE)`,
      [OTHER_GROUP, ORG_A]
    );
    await node(H2, HIDDEN_COMPARTMENT, '7');
    await node(K1, OTHER_GROUP, '8');
    // Both people with a group of their own may run the network.
    await pool().query("UPDATE users SET role = 'admin' WHERE id = $1", [USERS.netadmin.id]);
    await pool().query("UPDATE memberships SET role = 'admin' WHERE user_id = $1", [USERS.netadmin.id]);
    token.holder = await tokenFor(USERS.rootOwner);
    token.other = await tokenFor(USERS.rootNetadmin);
    token.nothing = await tokenFor(USERS.rootAdmin);
    token.plain = await tokenFor(USERS.admin);
    await pool().query('DELETE FROM hidden_openings');
    await openTo(pool(), HIDDEN_COMPARTMENT, await placeOf(USERS.owner.id));
    await openTo(pool(), OTHER_GROUP, await placeOf(USERS.netadmin.id));
    for (const name of Object.keys(token)) user[name] = (await resolveAccessToken(token[name])).user;

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    initTopologyWebSocket(server);
    initTopologySync();
    endpoint = `ws://127.0.0.1:${server.address().port}/ws/topology`;
    valkey.subscribeTopologyEvents((event) => heard.push(event));
  });

  after(async () => {
    for (const socket of sockets) socket.terminate();
    closeTopologyWebSocket();
    if (server) await new Promise((resolve) => server.close(resolve));
    await valkey.closeValkey();
    if (db) await db.cleanup();
  });

  const SEEN = {
    holder: [NODES.h1.id, H2.id, NODES.v1.id, NODES.v2.id],
    other: [K1.id, NODES.v1.id, NODES.v2.id],
    nothing: [NODES.v1.id, NODES.v2.id],
    plain: [NODES.v1.id, NODES.v2.id]
  };

  it('shows each session the devices of the groups open to it, on every page of the fleet', async () => {
    for (const [who, ids] of Object.entries(SEEN)) {
      const expected = [...ids].sort();
      const sorted = (list) => list.sort();
      const listed = await call(who, 'get', '/api/nodes').expect(200);
      assert.deepEqual(sorted(listed.body.nodes.map((n) => n.id)), expected, `${who}: devices`);
      const map = await call(who, 'get', '/api/stats/topology').expect(200);
      assert.deepEqual(sorted(map.body.nodes.map((n) => n.id)), expected, `${who}: map`);
      const scores = await call(who, 'get', '/api/risk/scores').expect(200);
      assert.deepEqual(sorted(scores.body.risk_scores.map((n) => n.id)), expected, `${who}: risk`);
      const overview = await call(who, 'get', '/api/stats/overview').expect(200);
      assert.equal(overview.body.total_nodes, ids.length, `${who}: overview`);
      const swiss = ids.filter((id) => id === H2.id || id === K1.id).length;
      assert.equal(overview.body.country_distribution.CH || 0, swiss, `${who}: countries`);
      const hybrid = await call(who, 'get', `/api/organizations/${ORG_A}/post-quantum`).expect(200);
      assert.equal(hybrid.body.devices, ids.length, `${who}: post-quantum`);
      assert.equal(hybrid.body.others, true, 'no session is told that it sees everything');
    }
  });

  it('answers a session that nothing is open to like an ordinary one', async () => {
    const hidden = [NODES.h1, H2, K1];
    const paths = [
      ['get', `/api/nodes`],
      ['get', `/api/risk/summary`],
      ['get', `/api/risk/events`],
      ['get', `/api/stats/topology/links`],
      ['get', `/api/stats/geo`],
      ['get', `/api/organizations/${ORG_A}/post-quantum`],
      ['get', `/api/acl/compiled/${NODES.v1.id}`],
      ...hidden.flatMap(({ id, vip }) => [
        ['get', `/api/nodes/${id}`],
        ['get', `/api/nodes/${id}/risk`],
        ['get', `/api/acl/compiled/${id}`],
        ['post', '/api/acl/preview', { node_id: id }],
        ['post', '/api/acl/simulate', { source_ip: NODES.v1.vip, destination_ip: vip }],
        ['post', '/api/acl/tests', { source_ip: NODES.v1.vip, destination_ip: vip, expect: 'DROP' }]
      ]),
      ['post', '/api/acl/impact', { default_policy: 'deny' }]
    ];
    for (const [method, path, body] of paths) {
      const mine = await answer('nothing', method, path, body);
      assert.deepEqual(mine, await answer('plain', method, path, body), `${method} ${path} ${JSON.stringify(body)}`);
    }
    const policy = await call('nothing', 'get', `/api/acl/compiled/${NODES.v1.id}`).expect(200);
    for (const { vip } of hidden) assert.ok(!JSON.stringify(policy.body).includes(`"${vip}"`), vip);
  });

  it('judges a packet and an impact by what is open to the session', async () => {
    const say = async (who, destination_ip) =>
      (await call(who, 'post', '/api/acl/simulate', { source_ip: NODES.v1.vip, destination_ip }).expect(200)).body;
    const unseen = (await say('plain', UNUSED.vip)).verdict;
    assert.match((await say('holder', NODES.h1.vip)).reason, /different sub-networks/);
    assert.match((await say('other', K1.vip)).reason, /different sub-networks/);
    for (const who of ['other', 'nothing']) assert.equal((await say(who, NODES.h1.vip)).verdict, unseen, who);
    const devices = async (who) =>
      (await call(who, 'post', '/api/acl/impact', { default_policy: 'deny' }).expect(200)).body.devices;
    assert.deepEqual(
      [await devices('holder'), await devices('other'), await devices('nothing'), await devices('plain')],
      [4, 3, 2, 2]
    );
  });

  it('keeps an assertion about a hidden device from whoever it is not open to, and still holds the network to it', async () => {
    const assertion = { source_ip: NODES.h1.vip, destination_ip: H2.vip, expect: 'ACCEPT' };
    const made = await call('holder', 'post', '/api/acl/tests', assertion).expect(201);
    const { id } = made.body.test;
    try {
      const listed = async (who) => (await call(who, 'get', '/api/acl/tests').expect(200)).body.tests.map((t) => t.id);
      assert.deepEqual(await listed('holder'), [id]);
      for (const who of ['other', 'nothing', 'plain']) {
        assert.deepEqual(await listed(who), [], who);
        const run = await call(who, 'post', '/api/acl/tests/run').expect(200);
        assert.deepEqual(run.body, { total: 0, failures: [] }, who);
        const removed = await answer(who, 'delete', `/api/acl/tests/${id}`);
        assert.deepEqual(removed, { status: 404, body: { error: `no policy test ${id}` } }, who);
      }
      const drop = { action: 'DROP', priority: 1 };
      for (const who of ['nothing', 'plain']) {
        const refused = await answer(who, 'post', '/api/acl/rules', drop);
        assert.deepEqual(refused, { status: 409, body: { error: 'policy_tests_failed', failures: [] } }, who);
      }
      const told = await call('holder', 'post', '/api/acl/rules', drop).expect(409);
      assert.equal(told.body.failures[0].test_id, id);
    } finally {
      await AclPolicyGuard.deleteTest(ORG_A, id);
    }
  });

  it('lets a session change nothing of a device that is not open to it, as of one that does not exist', async () => {
    const routes = [
      ['put', '', { name: 'taken-over' }],
      ['put', '', {}],
      ['delete', ''],
      ['post', '/revoke'],
      ['post', '/quarantine', {}],
      ['post', '/unquarantine', {}],
      ['post', '/action', {}],
      ['post', '/action', { action: 'quarantine' }],
      ['post', '/probe', {}],
      ['get', '/probe/x'],
      ['put', '/location', { country_code: 'IT' }],
      ['get', '/person'],
      ['put', '/person', { user_id: null }],
      ['post', '/approve'],
      ['post', '/reject'],
      ['post', '/rotate-key', {}],
      ['put', '/key-expiry', {}],
      ['put', '/router-port', { on: true }]
    ];
    const row = async () => (await pool().query('SELECT * FROM nodes WHERE id = $1', [NODES.h1.id])).rows[0];
    const before = await row();
    for (const who of ['other', 'nothing', 'plain']) {
      for (const [method, tail, body] of routes) {
        const there = await answer(who, method, `/api/nodes/${NODES.h1.id}${tail}`, body);
        const nowhere = await answer(who, method, `/api/nodes/${UNUSED.id}${tail}`, body);
        assert.deepEqual(there, nowhere, `${who} ${method} ${tail}`);
      }
      const link = { source_node_id: NODES.v1.id, target_node_id: NODES.h1.id, is_visible: false };
      const cut = await answer(who, 'post', '/api/stats/topology/link', link);
      assert.deepEqual(cut, { status: 404, body: { error: 'Node not found' } }, who);
    }
    assert.deepEqual(await row(), before);
    const renamed = await call('holder', 'put', `/api/nodes/${NODES.h1.id}`, { name: NODES.h1.id }).expect(200);
    assert.equal(renamed.body.node.id, NODES.h1.id);
    await call('holder', 'post', '/api/stats/topology/link', {
      source_node_id: NODES.v1.id,
      target_node_id: NODES.h1.id
    }).expect(200);
    const links = async (who) => (await call(who, 'get', '/api/stats/topology/links').expect(200)).body.links.length;
    assert.deepEqual([await links('holder'), await links('nothing'), await links('plain')], [2, 0, 0]);
  });

  it('counts what was sampled while hidden only for whom the group is open today', async () => {
    const start = Math.floor(Date.now() / 60000) * 60 - 1800;
    const at = (minute) => new Date((start + minute * 60) * 1000).toISOString();
    const sample = (device, minute, hidden) =>
      pool().query(
        `INSERT INTO node_metric_samples (sampled_at, node_id, organization_id, user_id, is_hidden, is_live,
                                          is_quarantined, rx_bytes, tx_bytes)
         VALUES ($1, $2, $3, $4, $5, TRUE, FALSE, 0, 0)`,
        [at(minute), device.id, ORG_A, device.user, hidden]
      );
    await pool().query('DELETE FROM node_metric_samples');
    for (const minute of [0, 1]) {
      await sample(NODES.h1, minute, true);
      await sample(K1, minute, true);
      // v1 was hidden in the first minute and is not now.
      await sample(NODES.v1, minute, minute === 0);
    }
    const past = async (who) => {
      const said = await call(who, 'get', `/api/stats/past?from=${at(0)}&to=${at(2)}`).expect(200);
      return Object.fromEntries(said.body.devices.map(({ id, states }) => [id, states[0][1]]));
    };
    const curve = async (who) =>
      (await call(who, 'get', '/api/stats/bandwidth?range=1h').expect(200)).body.bandwidth_series.map(
        (point) => point.traffic.total_nodes
      );
    const late = { [NODES.v1.id]: 'absent' };
    assert.deepEqual(await past('holder'), { ...late, [NODES.h1.id]: 'on' });
    assert.deepEqual(await past('other'), { ...late, [K1.id]: 'on' });
    assert.deepEqual(await past('nothing'), late);
    assert.deepEqual(await past('plain'), late);
    // The first sample is the base of the curve; the second holds the devices that count at that minute.
    assert.deepEqual(await curve('holder'), [2]);
    assert.deepEqual(await curve('other'), [2]);
    assert.deepEqual(await curve('nothing'), await curve('plain'));
    assert.deepEqual(await curve('nothing'), []);
  });

  const about = (id, owner) => ({ id, user_id: owner, organization_id: ORG_A });
  const connect = (who) =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint, { headers: { Authorization: `Bearer ${token[who]}` } });
      sockets.add(socket);
      const messages = [];
      socket.on('error', reject);
      socket.on('message', (data) => {
        messages.push(JSON.parse(data.toString()));
        if (messages.length === 1) resolve({ socket, messages });
      });
    });
  const until = async (ok) => {
    for (let i = 0; i < 300 && !ok(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(ok(), 'not within 3 s');
  };
  const eventAbout = async (action) => {
    heard.length = 0;
    await action();
    await until(() => heard.some((e) => e.event === 'probe:device'));
    return heard.find((e) => e.event === 'probe:device');
  };
  const listeners = (event) =>
    Object.keys(user)
      .filter((who) => isVisibleTo(user[who], event))
      .sort();

  it('gives an event about a hidden device to those its group is open to at that moment', async () => {
    const changed = () => broadcastNodeEvent('probe:device', about(NODES.h1.id, NODES.h1.user));
    assert.deepEqual(listeners(await eventAbout(changed)), ['holder']);
    await pool().query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [NODES.h1.id, OTHER_GROUP]);
    try {
      assert.deepEqual(listeners(await eventAbout(changed)), ['other']);
      // Made up before the move and sent after it: it names both groups, and nobody has both.
      const late = () =>
        broadcastNodeEvent('probe:device', {
          ...about(NODES.h1.id, NODES.h1.user),
          compartment_id: HIDDEN_COMPARTMENT
        });
      assert.deepEqual(listeners(await eventAbout(late)), []);
    } finally {
      await pool().query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [NODES.h1.id, HIDDEN_COMPARTMENT]);
    }
    // An event marked by an older server names no places.
    assert.deepEqual(listeners({ event: 'x', organization_id: ORG_A, hidden: true }), []);
  });

  it('sends over the socket neither the mark, nor the places, nor what the session may see', async () => {
    const clients = {};
    for (const who of Object.keys(token)) clients[who] = await connect(who);
    await broadcastNodeEvent('probe:hidden', about(NODES.h1.id, NODES.h1.user));
    await broadcastNodeEvent('probe:open', about(NODES.v1.id, NODES.v1.user));
    const got = (who) => clients[who].messages.map((m) => m.event).filter(Boolean);
    await until(() => Object.keys(clients).every((who) => got(who).includes('probe:open')));
    await until(() => got('holder').includes('probe:hidden'));
    for (const [who, { messages }] of Object.entries(clients)) {
      assert.deepEqual(got(who).includes('probe:hidden'), who === 'holder', who);
      const text = JSON.stringify(messages);
      for (const word of ['"sight"', '"places"', '"hidden"']) assert.ok(!text.includes(word), `${who}: ${word}`);
      assert.ok(!text.includes(await placeOf(USERS.owner.id)), `${who}: a place`);
    }
  });

  it('tells whoever removes or blocks a person only of the devices that are open to them', async () => {
    const person = async (id) => {
      await pool().query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1, $1, $2, 'x', 'user', $3)`,
        [id, `${id}@sec.test`, ORG_A]
      );
      await pool().query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG_A,
        'member'
      ]);
      const open = { id: `node-${id}-open`, vip: '100.64.60.1', user: id };
      const closed = { id: `node-${id}-closed`, vip: '100.64.60.2', user: id };
      if (id.endsWith('2')) Object.assign(open, { vip: '100.64.60.3' });
      if (id.endsWith('2')) Object.assign(closed, { vip: '100.64.60.4' });
      await node(open, null, id.endsWith('2') ? 'c' : 'a');
      await node(closed, HIDDEN_COMPARTMENT, id.endsWith('2') ? 'd' : 'b');
      return { id, open: open.id, closed: closed.id };
    };
    for (const [who, id, sees] of [
      ['holder', 'usr-leaver-1', true],
      ['nothing', 'usr-leaver-2', false]
    ]) {
      const leaver = await person(id);
      const expected = (sees ? [leaver.open, leaver.closed] : [leaver.open]).sort();
      const member = `/api/organizations/${ORG_A}/members/${leaver.id}`;
      const blocked = await call(who, 'post', `${member}/block`).expect(200);
      assert.deepEqual(blocked.body.held.sort(), expected, `${who}: block`);
      const unblocked = await call(who, 'post', `${member}/unblock`).expect(200);
      assert.equal(unblocked.body.waiting, expected.length, `${who}: unblock`);
      await pool().query('UPDATE nodes SET admission_hold = NULL, quarantine_reason = NULL WHERE user_id = $1', [id]);
      await pool().query('UPDATE nodes SET is_quarantined = FALSE WHERE user_id = $1', [id]);
      const removed = await call(who, 'delete', member).expect(200);
      assert.deepEqual(removed.body.held.sort(), expected, `${who}: remove`);
      assert.ok(!('unseen' in removed.body) && !('hidden' in removed.body));
      await settleAuditWrites();
      const { rows } = await pool().query('SELECT * FROM audit_events WHERE target_id = $1', [id]);
      assert.ok(rows.length >= 3);
      assert.ok(!JSON.stringify(rows).includes(leaver.closed), 'the log names nothing hidden, whoever acts');
    }
  });
});
