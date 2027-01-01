// Decoys (ADR 0055): who may try one, what a device says about its own, and when it is an alarm.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const NetmapService = require('../services/NetmapService');
const DecoyService = require('../services/DecoyService');

const ORG = 'org-dcy';
const OTHER = 'org-dcy-other';

describe('decoys', () => {
  let db;
  let pool;
  let app;
  const as = {};
  let nas;
  let laptop;

  async function enrol(name, { org = ORG, capabilities = [DecoyService.CAPABILITY] } = {}) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, capabilities }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    const { rows } = await pool.query(
      `UPDATE nodes SET organization_id = $2, name = $3, last_heartbeat = NOW(), is_healthy = TRUE WHERE id = $1
       RETURNING overlay_ipv4, overlay_ipv6`,
      [id, org, name]
    );
    return { id, name, credential: res.body.credential, v4: rows[0].overlay_ipv4, v6: rows[0].overlay_ipv6 };
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const id of [ORG, OTHER]) {
      await pool.query('INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, $2)', [
        id,
        'open'
      ]);
    }
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-dcy-${name}`;
      const platformRole = role === 'admin' ? 'admin' : 'user';
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', $3, $4)`,
        [id, `dcy-${name}`, platformRole, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        org,
        role
      ]);
      const token = await issueConsoleTestToken({
        sub: id,
        id,
        username: name,
        role: platformRole,
        organization_id: org
      });
      as[name] = { Authorization: `Bearer ${token}` };
    }
  });

  beforeEach(async () => {
    for (const table of ['services', 'acl_rules', 'compartments', 'nodes']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [[ORG, OTHER]]);
    }
    nas = await enrol('nas');
    laptop = await enrol('laptop');
    await pool.query("UPDATE nodes SET person_user_id = 'usr-dcy-anna' WHERE id = $1", [laptop.id]);
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const place = (body, who = 'admin') => request(app).post('/api/decoys').set(as[who]).send(body);
  const listed = async (who = 'admin') => (await request(app).get('/api/decoys').set(as[who])).body;
  const say = (node, body) =>
    request(app)
      .post('/v4/control/decoys')
      .set({ Authorization: `Bearer ${node.credential}` })
      .send({ active: [], in_use: [], touches: [], ...body });
  const touch = (over = {}) => ({
    peer_address: laptop.v4,
    port: 445,
    opened: 1,
    spoke: 0,
    first_seconds_ago: 20,
    last_seconds_ago: 5,
    ...over
  });
  async function active(kind = 'files', port = undefined) {
    const res = await place({ node_id: nas.id, kind, port });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    assert.strictEqual((await say(nas, { active: [res.body.decoy.port] })).status, 200);
    return res.body.decoy;
  }
  const alarms = async () => {
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT * FROM audit_events WHERE event_type = 'DECOY_TOUCHED' AND organization_id = $1 AND metadata_json->>'decoy_node_id' = $2",
      [ORG, nas.id]
    );
    return rows;
  };
  /** The first word of a policy about a TCP port of a peer. */
  const verdict = (entries, address, port) =>
    entries.find(
      (r) =>
        r.allowed_peer_vip === address &&
        ['ALL', 'TCP'].includes(r.protocol) &&
        r.port_ranges.some((p) => port >= p.start && port <= p.end)
    )?.action || 'DROP';
  const rule = (over) => AclEngine.createRule({ priority: 10, protocol: 'TCP', ...over }, { organizationId: ORG });

  it('goes to the device that holds it, and to nobody else', async () => {
    const decoy = await place({ node_id: nas.id, kind: 'files' });
    assert.deepStrictEqual(
      [decoy.status, decoy.body.decoy.port, decoy.body.decoy.state],
      [201, 445, 'waiting'],
      JSON.stringify(decoy.body)
    );
    await place({ node_id: nas.id, kind: 'other', port: 9100 });
    assert.deepStrictEqual((await NetmapService.buildNetmap(nas.id)).self.decoy_ports, [445, 9100]);
    assert.ok(!JSON.stringify(await NetmapService.buildNetmap(laptop.id)).includes('decoy'));
    const before = await NetmapService.getVersion();
    assert.strictEqual((await request(app).delete(`/api/decoys/${decoy.body.decoy.id}`).set(as.admin)).status, 200);
    assert.deepStrictEqual((await NetmapService.buildNetmap(nas.id)).self.decoy_ports, [9100]);
    assert.ok((await NetmapService.getVersion()) > before);
  });

  it('lets an attempt leave the device that makes it, and still lets nobody in', async () => {
    // A network with rules: the laptop may use the web page of the NAS and nothing else.
    await rule({ source_cidr: `${laptop.v4}/32`, destination_cidr: `${nas.v4}/32`, port_start: 80, port_end: 80 });
    const tv = await enrol('tv');
    const policies = async () => ({
      out: (await AclEngine.compilePolicyFor(laptop.id)).outbound_rules,
      into: (await AclEngine.compilePolicyFor(nas.id)).inbound_rules
    });
    await place({ node_id: nas.id, kind: 'files' });
    let p = await policies();
    assert.strictEqual(verdict(p.out, nas.v4, 445), 'DROP', 'open before the device said that it is a decoy');
    await say(nas, { active: [445] });
    p = await policies();
    assert.deepStrictEqual(
      [verdict(p.out, nas.v4, 445), verdict(p.into, laptop.v4, 445), verdict(p.out, nas.v4, 446)],
      ['ACCEPT', 'DROP', 'DROP']
    );
    // A device that cannot reach the NAS at all does not learn of it.
    assert.deepStrictEqual((await AclEngine.compilePolicyFor(tv.id)).outbound_rules, []);
    assert.deepStrictEqual((await NetmapService.buildNetmap(tv.id)).peers, []);
    // A program came to listen there: the way closes.
    await say(nas, { in_use: [445] });
    assert.strictEqual(verdict((await policies()).out, nas.v4, 445), 'DROP');
    await say(nas, { active: [445] });
    // What an administrator closed stays closed.
    await rule({
      priority: 1,
      source_cidr: `${laptop.v4}/32`,
      destination_cidr: `${nas.v4}/32`,
      port_start: 400,
      port_end: 500,
      action: 'DROP'
    });
    assert.strictEqual(verdict((await policies()).out, nas.v4, 445), 'DROP');
  });

  it('raises the alarm once when somebody speaks to it, and none for a look', async () => {
    await active();
    assert.strictEqual((await say(nas, { active: [445], touches: [touch()] })).status, 200);
    assert.strictEqual((await alarms()).length, 0);
    await say(nas, {
      active: [445],
      touches: [touch({ opened: 2, spoke: 1, first_seconds_ago: 3, last_seconds_ago: 0 })]
    });
    await say(nas, { active: [445], touches: [touch({ peer_address: laptop.v6, spoke: 4 })] });
    const [alarm, ...more] = await alarms();
    assert.strictEqual(more.length, 0);
    assert.deepStrictEqual(
      [alarm.severity, alarm.target_id, alarm.message],
      ['critical', laptop.id, 'laptop tried to use a decoy on nas, port 445']
    );
    const { touches } = await listed();
    assert.strictEqual(touches.length, 1);
    const [t] = touches;
    assert.deepStrictEqual(
      [t.source_name, t.person, t.device_name, t.opened, t.spoke, t.source_blocked],
      ['laptop', 'dcy-anna', 'nas', 4, 5, false]
    );
    const age = (at) => (Date.now() - new Date(at)) / 1000;
    assert.ok(age(t.first_at) >= 19 && age(t.last_at) < 5, `${t.first_at} ${t.last_at}`);
  });

  it('starts anew after somebody has looked, and stays silent about a device that does it on purpose', async () => {
    await active();
    const again = () => say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    await again();
    const review = (id, body) => request(app).post(`/api/decoys/touches/${id}/review`).set(as.admin).send(body);
    const first = (await listed()).touches[0];
    assert.strictEqual((await review(first.id, {})).status, 200);
    assert.strictEqual((await review(first.id, {})).status, 404);
    await again();
    assert.strictEqual((await alarms()).length, 2);
    const second = (await listed()).touches.find((t) => !t.reviewed_at);
    assert.strictEqual((await review(second.id, { expected: true })).status, 200);
    await again();
    assert.strictEqual((await alarms()).length, 2);
    const now = await listed();
    assert.deepStrictEqual(
      [now.touches.filter((t) => !t.reviewed_at).length, now.expected],
      [0, [{ id: laptop.id, name: 'laptop' }]]
    );
    assert.strictEqual((await request(app).delete(`/api/decoys/expected/${laptop.id}`).set(as.admin)).status, 200);
    await again();
    assert.strictEqual((await alarms()).length, 3);
  });

  it('believes a device about its own decoys only', async () => {
    await active();
    const other = await enrol('other');
    await say(other, { active: [445], touches: [touch({ spoke: 1 })] });
    await say(nas, { active: [445], touches: [touch({ port: 9999, spoke: 1 })] });
    assert.strictEqual((await alarms()).length, 0);
    assert.strictEqual((await listed()).touches.length, 0);
    // An address that is no device of this network is kept without a name, its own or anybody else's.
    const foreign = await enrol('foreign', { org: OTHER });
    await say(nas, { active: [445], touches: [touch({ peer_address: foreign.v4, spoke: 1 })] });
    const [t] = (await listed()).touches;
    assert.deepStrictEqual([t.source_name, t.source_node_id, t.source_address], [null, null, '']);
    for (const wrong of [
      { touches: [touch({ peer_address: 'nas' })] },
      { touches: [touch({ peer_address: 'fe80::1%eth0' })] },
      { touches: [touch({ port: 0 })] },
      { touches: [touch({ opened: 1e25 })] },
      { active: [1e25] },
      { touches: [touch({ opened: -1 })] },
      { active: Array(17).fill(1) }
    ]) {
      assert.strictEqual((await say(nas, wrong)).status, 400, JSON.stringify(wrong));
    }
    assert.strictEqual(
      (await request(app).post('/v4/control/decoys').set(as.admin).send({ active: [], in_use: [], touches: [] }))
        .status,
      401
    );
  });

  it('cannot be flooded by the device that holds it', async () => {
    await active();
    const most = 4294967295;
    const touches = Array.from({ length: 1023 }, (_, i) =>
      touch({ peer_address: `203.0.${i >> 8}.${i & 255}`, opened: most, spoke: most })
    );
    assert.strictEqual((await say(nas, { active: [445], touches: [...touches, touch({ spoke: 1 })] })).status, 200);
    const said = (await alarms()).map((a) => a.message).sort();
    assert.deepStrictEqual(said, [
      'An unknown address tried to use a decoy on nas, port 445',
      'laptop tried to use a decoy on nas, port 445'
    ]);
    const list = await request(app).get('/api/decoys').set(as.admin);
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(list.body.touches.map((t) => t.opened).sort(), [1, 2147483647]);
    assert.deepStrictEqual(list.body.touches.map((t) => t.last_address).sort(), ['203.0.0.0', null]);
    // A device of the network that the holder never hears from is not named either.
    await rule({ source_cidr: `${laptop.v4}/32`, destination_cidr: `${nas.v4}/32`, port_start: 80, port_end: 80 });
    const tv = await enrol('tv');
    await say(nas, { active: [445], touches: [touch({ peer_address: tv.v4, spoke: 1 })] });
    assert.ok((await listed()).touches.every((t) => t.source_name !== 'tv'));
    // One device after another, looked at each time, ends at the limit for an hour.
    for (let n = 0; n < 25; n++) {
      await pool.query('UPDATE decoy_touches SET reviewed_at = NOW()');
      await say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    }
    assert.strictEqual((await alarms()).length, 20);
    // What came when the hour had none left is an alarm with the next attempt after it.
    await pool.query("UPDATE decoy_touches SET alarmed_at = alarmed_at - INTERVAL '61 minutes'");
    await say(nas, { active: [445], touches: [touch()] });
    await say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    assert.strictEqual((await alarms()).length, 21);
  });

  it('and a service never get the same port, however close they come', async () => {
    for (let port = 7000; port < 7015; port++) {
      const [decoy, service] = await Promise.all([
        place({ node_id: nas.id, kind: 'other', port }),
        request(app).post('/api/services').set(as.admin).send({ node_id: nas.id, name: 'Shell', kind: 'ssh', port })
      ]);
      assert.deepStrictEqual([decoy.status, service.status].sort(), [201, 409], `port ${port}`);
    }
  });

  it('refuses what cannot work', async () => {
    const phone = await enrol('phone', { capabilities: [] });
    const code = async (body, who) => {
      const res = await place(body, who);
      return res.body.code || res.status;
    };
    assert.strictEqual(await code({ node_id: phone.id, kind: 'ssh' }), 'device_cannot');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'other' }), 'invalid_port');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'other', port: 32768 }), 'port_in_passing');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'toString' }), 'invalid_request');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'ssh' }, 'stranger'), 'no_such_device');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'ssh' }, 'auditor'), 'administrators_only');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'ssh' }, 'anna'), 'administrators_only');
    assert.strictEqual(await code({ node_id: nas.id, kind: 'ssh' }), 201);
    assert.strictEqual(await code({ node_id: nas.id, kind: 'ssh' }), 'port_has_decoy');
    const service = (port) =>
      request(app).post('/api/services').set(as.admin).send({ node_id: nas.id, name: 'Shell', kind: 'ssh', port });
    assert.strictEqual((await service(22)).body.code, 'port_has_decoy');
    const made = await service(2222);
    assert.strictEqual(made.status, 201);
    assert.strictEqual(await code({ node_id: nas.id, kind: 'other', port: 2222 }), 'port_has_service');
    const moved = await request(app).put(`/api/services/${made.body.service.id}`).set(as.admin).send({ port: 22 });
    assert.strictEqual(moved.body.code, 'port_has_decoy');
    for (let port = 5000; port < 5015; port++) await place({ node_id: nas.id, kind: 'other', port });
    assert.strictEqual(await code({ node_id: nas.id, kind: 'other', port: 6000 }), 'too_many_decoys');
  });

  it('is seen by whoever runs the network, without what is hidden from them', async () => {
    const decoy = await active();
    await say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    assert.strictEqual((await listed('auditor')).decoys.length, 1);
    assert.strictEqual((await request(app).get('/api/decoys').set(as.anna)).status, 403);
    assert.deepStrictEqual((await listed('stranger')).decoys, []);
    assert.strictEqual((await request(app).delete(`/api/decoys/${decoy.id}`).set(as.stranger)).status, 404);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-dcy-hidden', $1, 'Hidden', 'dcy-hidden', TRUE)`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-dcy-hidden' WHERE id = $1", [laptop.id]);
    const seen = await listed();
    assert.deepStrictEqual([seen.touches.length, seen.devices.some((d) => d.id === laptop.id)], [0, false]);
    // Nor by its address, when the one with the decoy no longer had to do with it.
    await pool.query("UPDATE decoy_touches SET source_node_id = NULL, source_name = NULL, source_address = ''");
    const [without] = (await listed()).touches;
    assert.deepStrictEqual([without.source_address, without.last_address], ['', null]);
  });

  it('that stood on a hidden device is named in the log only to who has the hidden groups open', async () => {
    await active();
    await say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-dcy-hidden', $1, 'Hidden', 'dcy-hidden', TRUE)`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-dcy-hidden' WHERE id = $1", [nas.id]);
    const token = await issueConsoleTestToken({
      sub: 'usr-dcy-admin',
      id: 'usr-dcy-admin',
      username: 'admin',
      role: 'admin',
      organization_id: ORG,
      compartment_access: 'root'
    });
    const opened = { Authorization: `Bearer ${token}` };
    const [seen] = (await request(app).get('/api/decoys').set(opened)).body.touches;
    await request(app).post(`/api/decoys/touches/${seen.id}/review`).set(opened).send({}).expect(200);
    await settleAuditWrites();
    const looked = async (headers) =>
      (await request(app).get('/api/audit/events').set(headers).expect(200)).body.audit_logs.filter(
        (entry) => entry.event_type === 'DECOY_REVIEWED' && entry.details?.touch_id === seen.id
      ).length;
    assert.deepStrictEqual([await looked(opened), await looked(as.admin)], [1, 0]);
  });

  it('forgets after three months', async () => {
    await active();
    await say(nas, { active: [445], touches: [touch({ spoke: 1 })] });
    await DecoyService.forget();
    assert.strictEqual((await listed()).touches.length, 1);
    await pool.query("UPDATE decoy_touches SET last_at = NOW() - INTERVAL '91 days' WHERE source_node_id = $1", [
      laptop.id
    ]);
    await DecoyService.forget();
    assert.strictEqual((await listed()).touches.length, 0);
  });
});
