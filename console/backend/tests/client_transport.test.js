// What an app device says about its own connection (ADR 0040 addendum part C): the method it uses
// (direct UDP or the relay), why it left UDP, and whether its exit answers. The device's own word:
// validated against closed lists, stored with the time it was said, shown to the owner and to
// administrators only, announced on node:updated when it changes and never otherwise, and never
// used to decide anything.
process.env.SOVEREIGN_NODE_UPDATED_DEBOUNCE_MS = '40';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { createApp } = require('../server');
const NodeLive = require('../services/NodeLive');
const NetmapService = require('../services/NetmapService');
const ClientTransport = require('../services/ClientTransport');

const ORG_A = 'org-sec-a';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowUnix = () => Math.floor(Date.now() / 1000);

describe('Client transport: the app reports its own method and whether its exit answers', () => {
  let db;
  let pool;
  let app;
  let fx;
  const bearer = (t) => ({ Authorization: `Bearer ${t}` });

  async function enrol(owner) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false }
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET organization_id = $1, user_id = $2, last_heartbeat = now() WHERE id = $3', [
      ORG_A,
      owner,
      id
    ]);
    return { id, credential: res.body.credential };
  }
  const beat = (node, clientTransport) =>
    request(app)
      .post('/v4/control/heartbeat')
      .set(bearer(node.credential))
      .send({ node_id: node.id, ...(clientTransport === undefined ? {} : { client_transport: clientTransport }) });
  const report = (over = {}) => ({ method: 'udp', since_unix: nowUnix() - 30, ...over });
  const apiNode = async (id, token) => (await request(app).get(`/api/nodes/${id}`).set(bearer(token))).body.node;
  const row = async (id) => (await pool.query('SELECT * FROM nodes WHERE id = $1', [id])).rows[0];
  const countFor = (seen, id) => seen.filter((x) => x === id).length;

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    fx = await createOrgFixture(pool);
  });

  after(async () => {
    NodeLive.reset();
    if (db) await db.cleanup();
    try {
      await require('../db/valkey').closeValkey();
    } catch {
      // already closed
    }
  });

  describe('storage', () => {
    it('stores the method, since when, why UDP was left, the exit state and when it was said', async () => {
      const n = await enrol(fx.ids.memberA);
      const since = nowUnix() - 120;
      const res = await beat(n, {
        method: 'relay',
        since_unix: since,
        udp_failed_reason: 'no_handshake',
        exit_state: 'not_answering'
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const r = await row(n.id);
      assert.equal(r.client_transport_method, 'relay');
      assert.equal(Math.floor(new Date(r.client_transport_since).getTime() / 1000), since);
      assert.equal(r.client_udp_failed_reason, 'no_handshake');
      assert.equal(r.client_exit_state, 'not_answering');
      assert.ok(Date.now() - new Date(r.client_transport_reported_at).getTime() < 10_000);
    });

    it('a device on UDP keeps no reason for having left it, and a device with no exit keeps no exit state', async () => {
      const n = await enrol(fx.ids.memberA);
      await beat(n, report({ method: 'udp', udp_failed_reason: 'went_quiet' })).expect(200);
      const r = await row(n.id);
      assert.equal(r.client_transport_method, 'udp');
      assert.equal(r.client_udp_failed_reason, null);
      assert.equal(r.client_exit_state, null);
    });

    it('a heartbeat without the field changes nothing already stored', async () => {
      const n = await enrol(fx.ids.memberA);
      await beat(n, report({ method: 'relay' })).expect(200);
      await beat(n).expect(200);
      assert.equal((await row(n.id)).client_transport_method, 'relay');
    });

    it('migration 063 refuses a value outside the closed lists even from SQL', async () => {
      const n = await enrol(fx.ids.memberA);
      for (const [col, val] of [
        ['client_transport_method', 'wss'],
        ['client_udp_failed_reason', 'because'],
        ['client_exit_state', 'dead']
      ]) {
        await assert.rejects(pool.query(`UPDATE nodes SET ${col} = $1 WHERE id = $2`, [val, n.id]), /check/i, col);
      }
    });
  });

  describe('validation: closed lists in storage, bounded strings on the wire, the node speaks only for itself', () => {
    it('accepts the heartbeat and stores nothing for an unknown, malformed or oversized report', async () => {
      const n = await enrol(fx.ids.memberA);
      const long = 'x'.repeat(5000);
      const bad = [
        report({ method: 'quic' }),
        report({ method: 'wss' }),
        report({ method: long }),
        report({ method: 'relay', udp_failed_reason: long }),
        report({ method: 'relay', udp_failed_reason: 'unknown' }),
        report({ exit_state: 'active; DROP TABLE nodes' }),
        report({ since_unix: -1 }),
        report({ since_unix: 'yesterday' }),
        report({ extra: 'field' }),
        { since_unix: nowUnix() },
        'relay',
        42,
        [report()]
      ];
      for (const b of bad) {
        const res = await beat(n, b);
        assert.equal(res.status, 200, JSON.stringify(b).slice(0, 80));
      }
      assert.equal((await row(n.id)).client_transport_method, null);
    });

    it('an unknown method still lets the rest of the heartbeat apply, and leaves an earlier report as it was', async () => {
      const n = await enrol(fx.ids.memberA);
      assert.equal((await beat(n, report({ method: 'relay', udp_failed_reason: 'error' }))).status, 200);
      const before = await row(n.id);
      await pool.query("UPDATE nodes SET last_heartbeat = now() - interval '10 minutes' WHERE id = $1", [n.id]);
      const res = await request(app)
        .post('/v4/control/heartbeat')
        .set(bearer(n.credential))
        .send({ node_id: n.id, cpu_usage_pct: 37, client_transport: report({ method: 'quic' }) });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const after = await row(n.id);
      assert.ok(Date.now() - new Date(after.last_heartbeat).getTime() < 60_000, 'last_heartbeat moved');
      assert.equal(after.client_transport_method, 'relay', 'the earlier report is left alone');
      assert.equal(after.client_udp_failed_reason, 'error');
      assert.equal(String(after.client_transport_reported_at), String(before.client_transport_reported_at));
    });

    it('counts what it ignores and never logs a value the device sent', async () => {
      const n = await enrol(fx.ids.memberA);
      const logger = require('../utils/logger');
      const lines = [];
      const orig = logger.warn;
      logger.warn = (m) => lines.push(String(m));
      const start = ClientTransport.ignoredCount();
      try {
        await beat(n, report({ method: 'quic-secret-marker' }));
        await beat(n, report({ method: 'quic-secret-marker' }));
      } finally {
        logger.warn = orig;
      }
      assert.equal(ClientTransport.ignoredCount() - start, 2);
      assert.ok(lines.length <= 1, 'rate-limited');
      assert.ok(!lines.join(' ').includes('secret-marker'));
    });

    it('ignores, with the beat still accepted, a method that began in the future', async () => {
      const n = await enrol(fx.ids.memberA);
      const res = await beat(n, report({ since_unix: nowUnix() + 3600 }));
      assert.equal(res.status, 200);
      assert.equal((await row(n.id)).client_transport_method, null);
    });

    it("another node's credential cannot set a report for this node", async () => {
      const a = await enrol(fx.ids.memberA);
      const b = await enrol(fx.ids.member2A);
      const res = await request(app)
        .post('/v4/control/heartbeat')
        .set(bearer(b.credential))
        .send({ node_id: a.id, client_transport: report({ method: 'relay' }) });
      assert.notEqual(res.status, 500);
      assert.equal((await row(a.id)).client_transport_method, null, 'a node must not speak for another');
    });

    it('sanitize is strict: no coercion of a near miss into a valid report', () => {
      assert.equal(ClientTransport.sanitize({ method: 'UDP', since_unix: 1 }), null);
      assert.equal(ClientTransport.sanitize({ method: 'udp', since_unix: 1.5 }), null);
      assert.equal(ClientTransport.sanitize({ method: 'udp', since_unix: 1, exit_state: 'Answering' }), null);
      assert.deepEqual(ClientTransport.sanitize({ method: 'relay', since_unix: 1, udp_failed_reason: 'error' }), {
        method: 'relay',
        since: 1,
        reason: 'error',
        exit: null
      });
    });
  });

  describe('visibility: the device owner and administrators only', () => {
    it('shows it to the owner of the device and to administrators, and to nobody else', async () => {
      const n = await enrol(fx.ids.memberA);
      await beat(n, {
        method: 'relay',
        since_unix: nowUnix() - 60,
        udp_failed_reason: 'went_quiet',
        exit_state: 'answering'
      }).expect(200);
      for (const who of ['memberA', 'ownerA', 'adminA', 'netAdminA', 'superAdmin']) {
        const ct = (await apiNode(n.id, fx.tokens[who])).client_transport;
        assert.ok(ct, `${who} must see it`);
        assert.equal(ct.method, 'relay', who);
        assert.equal(ct.udp_failed_reason, 'went_quiet', who);
        assert.equal(ct.exit_state, 'answering', who);
        assert.ok(ct.since && ct.reported_at, who);
      }
      // An auditor reads the device and does not get the device's own word about its connection.
      const auditor = await apiNode(n.id, fx.tokens.auditorA);
      assert.equal(auditor.id, n.id);
      assert.equal(auditor.client_transport, null);
      for (const who of ['member2A', 'adminB', 'memberB']) {
        const res = await request(app).get(`/api/nodes/${n.id}`).set(bearer(fx.tokens[who]));
        assert.equal(res.status, 404, who);
        assert.ok(!JSON.stringify(res.body).includes('relay'), who);
      }
      assert.equal((await request(app).get(`/api/nodes/${n.id}`)).status, 401);
    });

    it('the list follows the same rule, and a colleague member never lists the device', async () => {
      const n = await enrol(fx.ids.memberA);
      await beat(n, report({ method: 'relay' })).expect(200);
      const find = async (who) => {
        const list = await request(app).get('/api/nodes?limit=200').set(bearer(fx.tokens[who]));
        return list.body.nodes.find((x) => x.id === n.id);
      };
      assert.equal((await find('memberA')).client_transport.method, 'relay');
      assert.equal((await find('adminA')).client_transport.method, 'relay');
      assert.equal((await find('auditorA')).client_transport, null);
      assert.equal(await find('member2A'), undefined);
    });

    it('the topology the node panel reads follows the same rule', async () => {
      const n = await enrol(fx.ids.memberA);
      await beat(n, report({ method: 'relay', udp_failed_reason: 'no_handshake', exit_state: 'not_answering' })).expect(
        200
      );
      const find = async (who) => {
        const topo = await request(app).get('/api/stats/topology').set(bearer(fx.tokens[who]));
        assert.equal(topo.status, 200, who);
        return topo.body.nodes.find((x) => x.id === n.id);
      };
      for (const who of ['memberA', 'adminA', 'ownerA', 'netAdminA']) {
        const ct = (await find(who)).client_transport;
        assert.equal(ct.method, 'relay', who);
        assert.equal(ct.exit_state, 'not_answering', who);
      }
      assert.equal((await find('auditorA')).client_transport, null);
      assert.equal(await find('member2A'), undefined);
      const raw = JSON.stringify((await request(app).get('/api/stats/topology').set(bearer(fx.tokens.adminA))).body);
      assert.ok(!raw.includes('client_transport_method') && !raw.includes('"user_id"'), 'no raw column leaks');
    });

    it('is null when nothing was reported, and when the last report is too old to be the state now', async () => {
      const n = await enrol(fx.ids.memberA);
      assert.equal((await apiNode(n.id, fx.tokens.adminA)).client_transport, null);
      await beat(n, report()).expect(200);
      assert.ok((await apiNode(n.id, fx.tokens.adminA)).client_transport);
      await pool.query(
        'UPDATE nodes SET client_transport_reported_at = now() - make_interval(secs => $2) WHERE id = $1',
        [n.id, ClientTransport.FRESH_SECONDS + 30]
      );
      assert.equal((await apiNode(n.id, fx.tokens.adminA)).client_transport, null);
    });
  });

  describe('live: node:updated on change only', () => {
    it('announces a new report, a move to the relay and a change of the exit, and nothing for a repeat', async () => {
      const seen = [];
      NodeLive.setPublisher(async (id) => seen.push(id));
      NodeLive.setDebounceMs(250);
      try {
        const n = await enrol(fx.ids.memberA);
        const since = nowUnix() - 10;
        const relay = (extra) => ({
          method: 'relay',
          since_unix: nowUnix(),
          udp_failed_reason: 'no_handshake',
          ...extra
        });

        await beat(n, { method: 'udp', since_unix: since }).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 1, 'the first report is a change');

        for (let i = 0; i < 4; i += 1) await beat(n, { method: 'udp', since_unix: since }).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 1, 'the same report four times announces nothing');

        await beat(n, relay()).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 2, 'a move to the relay is a change');

        await beat(n, relay({ exit_state: 'answering' })).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 3, 'the exit state appearing is a change');

        await beat(n, relay({ exit_state: 'not_answering' })).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 4, 'the exit going silent is a change');

        // A report that went stale and comes back is announced: the console had stopped showing it.
        await pool.query(
          "UPDATE nodes SET client_transport_reported_at = now() - interval '10 minutes' WHERE id = $1",
          [n.id]
        );
        await beat(n, relay({ exit_state: 'not_answering' })).expect(200);
        await sleep(400);
        assert.equal(countFor(seen, n.id), 5, 'a report that comes back after silence is a change');
      } finally {
        NodeLive.setPublisher(null);
        NodeLive.setDebounceMs(Number(process.env.SOVEREIGN_NODE_UPDATED_DEBOUNCE_MS));
      }
    });
  });

  describe('never used to decide anything', () => {
    it('a report of the relay changes neither the netmap version nor the node record that policy reads', async () => {
      const n = await enrol(fx.ids.memberA);
      const before = await row(n.id);
      const version = await NetmapService.getVersion();
      await beat(n, report({ method: 'relay', udp_failed_reason: 'error', exit_state: 'answering' })).expect(200);
      const after = await row(n.id);
      assert.equal(await NetmapService.getVersion(), version);
      for (const col of ['role', 'is_quarantined', 'exit_node_id', 'organization_id', 'transport', 'public_key']) {
        assert.deepEqual(after[col], before[col], col);
      }
    });
  });
});
