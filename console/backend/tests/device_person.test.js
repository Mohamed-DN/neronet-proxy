// Whose device it is, as the netmap tells a node (migration 065). Real database, real routes.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const REGISTRATION_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = REGISTRATION_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { createApp } = require('../server');
const { settleAuditWrites } = require('../utils/audit');
const DevicePersonService = require('../services/DevicePersonService');
const NetmapService = require('../services/NetmapService');

const hex = () => crypto.randomBytes(32).toString('hex');

describe('The person behind a device', () => {
  let dbHelper, pool, app, fx, org;

  const put = (who, id, body) =>
    request(app)
      .put(`/api/nodes/${id}/person`)
      .set({ Authorization: `Bearer ${fx.tokens[who]}` })
      .send(body);
  const identities = async (nodeId = 'node-server') => {
    const netmap = await NetmapService.buildNetmap(nodeId);
    return new Map((netmap.identities || []).map((i) => [i.node_id, i]));
  };
  const personOf = async (id) => {
    const { person_id: person, person_source: source } = (await identities()).get(id);
    return person ? [person, source] : null;
  };
  const signIn = (session, nodeId, userId) =>
    pool.query(
      `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id,
         platform, device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at, auth_epoch,
         absolute_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'linux', 'x', '{app:self}', $7, NOW() + INTERVAL '1 hour', $8,
         NOW() + INTERVAL '1 day', 1, NOW() + INTERVAL '30 days')`,
      [session, userId, org, hex(), hex(), nodeId, hex(), hex()]
    );
  /** Runs a change and says whether the netmap version moved with it. */
  const moves = async (change) => {
    const seen = await NetmapService.getVersion();
    await change();
    return (await NetmapService.getVersion()) > seen;
  };

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    fx = await createOrgFixture(pool);
    org = 'org-sec-a';
    const node = (id, ip, extra = {}) => {
      const row = { role: 'CLIENT_ORIGIN', kind: 'mesh', psk: null, gateway: null, endpoint: null, ...extra };
      return pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy,
                            is_quarantined, device_kind, preshared_key, gateway_node_id, profile_gateway_endpoint)
         VALUES ($1::text, $2, $3, $1::text, $4, $5, $6, $7, TRUE, FALSE, $8, $9, $10, $11)`,
        [
          id,
          org,
          fx.ids.ownerA,
          ip,
          `fd00:71::${ip.split('.').pop()}`,
          hex(),
          row.role,
          row.kind,
          row.psk,
          row.gateway,
          row.endpoint
        ]
      );
    };
    await node('node-server', '100.64.71.1');
    await node('node-laptop', '100.64.71.2');
    await node('node-exit', '100.64.71.3', { role: 'EXIT_BRIDGE' });
    await node('node-gateway', '100.64.71.4', { endpoint: 'gw.example.com:51820' });
    await node('node-router', '100.64.71.5');
    await node('node-phone', '100.64.71.6', {
      kind: 'profile',
      gateway: 'node-gateway',
      psk: crypto.randomBytes(32).toString('base64')
    });
    await pool.query(
      `INSERT INTO network_routes (id, network_id, network_cidr, routing_peers)
       VALUES ('route-1', 'lan', '192.168.50.0/24', '[{"node_id":"node-router","priority":1}]')`
    );
  });
  beforeEach(async () => {
    await pool.query('DELETE FROM app_sessions');
    await pool.query('UPDATE nodes SET person_user_id = NULL');
    await pool.query('UPDATE nodes SET person_source = NULL');
    await pool.query("UPDATE users SET status = 'active'");
  });
  after(() => dbHelper.cleanup());

  it('lists every device the node may hear from, with its key and what carries it', async () => {
    const all = await identities();
    assert.deepStrictEqual([...all.keys()].sort(), [
      'node-exit',
      'node-gateway',
      'node-laptop',
      'node-phone',
      'node-router'
    ]);
    const key = (await pool.query("SELECT public_key FROM nodes WHERE id = 'node-laptop'")).rows[0].public_key;
    assert.deepStrictEqual(all.get('node-laptop'), {
      node_id: 'node-laptop',
      public_key_hex: key,
      addresses: ['100.64.71.2', 'fd00:71::2']
    });
    assert.strictEqual(all.get('node-phone').via, 'node-gateway');
    for (const id of ['node-exit', 'node-gateway', 'node-router']) assert.strictEqual(all.get(id).forwards, true, id);
  });

  it('never takes the account a device was enrolled under for its person', async () => {
    for (const identity of (await identities()).values()) assert.ok(!('person_id' in identity), identity.node_id);
  });

  it('may be seen by who enrolled it, and changed only by its person and an administrator', async () => {
    const as = (who) => ({ Authorization: `Bearer ${fx.tokens[who]}` });
    const answers = async (who) => [
      (await request(app).get('/api/nodes/node-phone').set(as(who))).status,
      (await request(app).put('/api/nodes/node-phone').set(as(who)).send({ name: 'node-phone' })).status,
      (await request(app).put('/api/devices/node-phone/exit').set(as(who)).send({ exit_node_id: null })).status
    ];
    await pool.query("UPDATE nodes SET user_id = $1 WHERE id = 'node-phone'", [fx.ids.memberA]);
    await pool.query('UPDATE organizations SET exit_self_service = TRUE WHERE id = $1', [org]);
    assert.deepStrictEqual(await answers('memberA'), [200, 200, 200]);
    await pool.query("UPDATE nodes SET person_user_id = $1 WHERE id = 'node-phone'", [fx.ids.memberA]);
    assert.deepStrictEqual(await answers('memberA'), [200, 200, 200]);
    await pool.query("UPDATE nodes SET person_user_id = $1 WHERE id = 'node-phone'", [fx.ids.ownerA]);
    assert.deepStrictEqual(await answers('memberA'), [200, 403, 403]);
    assert.deepStrictEqual(await answers('ownerA'), [200, 200, 200]);
    await pool.query("UPDATE nodes SET user_id = $1 WHERE id = 'node-phone'", [fx.ids.ownerA]);
  });

  it('takes the person who signed in on the device, until the session ends', async () => {
    assert.ok(await moves(() => signIn('s1', 'node-laptop', fx.ids.memberA)));
    assert.deepStrictEqual(await personOf('node-laptop'), [fx.ids.memberA, 'signed-in']);
    assert.ok(await moves(() => pool.query("UPDATE app_sessions SET revoked_at = NOW() WHERE id = 's1'")));
    assert.strictEqual(await personOf('node-laptop'), null);
  });

  it('gives a device assigned to one person and used by another to neither', async () => {
    await signIn('s1', 'node-laptop', fx.ids.memberA);
    await put('adminA', 'node-laptop', { user_id: fx.ids.member2A }).expect(200);
    assert.strictEqual(await personOf('node-laptop'), null);
  });

  it('lets an administrator name the person or nobody, and records it', async () => {
    let res;
    assert.ok(await moves(async () => (res = await put('adminA', 'node-phone', { user_id: fx.ids.memberA }))));
    assert.deepStrictEqual([res.status, res.body], [200, { node_id: 'node-phone', person_user_id: fx.ids.memberA }]);
    assert.deepStrictEqual(await personOf('node-phone'), [fx.ids.memberA, 'assigned']);
    await settleAuditWrites();
    const audit = await pool.query("SELECT metadata_json FROM audit_events WHERE event_type = 'NODE_PERSON_SET'");
    assert.strictEqual(audit.rows.length, 2);
    assert.ok(await moves(() => put('ownerA', 'node-phone', { user_id: null }).expect(200)));
    assert.strictEqual(await personOf('node-phone'), null);
  });

  it("keeps a device nobody's, whoever signs in on it", async () => {
    const get = async () =>
      (
        await request(app)
          .get('/api/nodes/node-laptop/person')
          .set({ Authorization: `Bearer ${fx.tokens.adminA}` })
      ).body;
    await signIn('s1', 'node-laptop', fx.ids.memberA);
    assert.deepStrictEqual(await personOf('node-laptop'), [fx.ids.memberA, 'signed-in']);
    assert.strictEqual((await get()).nobody, false);

    const nobody = () => put('adminA', 'node-laptop', { user_id: null }).expect(200);
    assert.ok(await moves(nobody), 'the other devices hear of it at once');
    assert.strictEqual(await personOf('node-laptop'), null);
    assert.ok(!(await DevicePersonService.peopleOf(org)).has('node-laptop'), 'so no service, group or network either');
    const now = await get();
    assert.deepStrictEqual([now.nobody, now.person_id, now.signed_in.length], [true, null, 1]);
    assert.ok(!(await moves(nobody)), 'nothing changed the second time');

    const back = () => put('adminA', 'node-laptop', { user_id: null, signed_in: true }).expect(200);
    assert.ok(await moves(back));
    assert.deepStrictEqual(await personOf('node-laptop'), [fx.ids.memberA, 'signed-in']);
    assert.ok(!(await moves(back)));
    for (const wrong of [
      { user_id: fx.ids.memberA, signed_in: true },
      { user_id: null, signed_in: 'yes' },
      { signed_in: true }
    ]) {
      await put('adminA', 'node-laptop', wrong).expect(400);
    }
  });

  it("is nobody's once the account that an administrator chose is deleted", async () => {
    await pool.query(
      "INSERT INTO users (id, username, email, password_hash, role) VALUES ('usr-gone', 'gone', 'gone@example.test', 'x', 'user')"
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-gone', 'usr-gone', $1, 'member')",
      [org]
    );
    await put('adminA', 'node-laptop', { user_id: 'usr-gone' }).expect(200);
    await signIn('s1', 'node-laptop', fx.ids.memberA);
    await pool.query("DELETE FROM users WHERE id = 'usr-gone'");
    assert.strictEqual(await personOf('node-laptop'), null);
  });

  it('tells how many devices the update changes, and moves the version only for them', async () => {
    const sql = require('node:fs').readFileSync(
      require('node:path').join(__dirname, '../db/migrations/135_nobodys_device.sql'),
      'utf8'
    );
    const client = await pool.connect();
    const said = [];
    const hear = (notice) => notice.severity === 'WARNING' && said.push(notice.message);
    client.on('notice', hear);
    try {
      assert.ok(!(await moves(() => client.query(sql))));
      await put('adminA', 'node-laptop', { user_id: null }).expect(200);
      await signIn('s1', 'node-laptop', fx.ids.memberA);
      assert.ok(await moves(() => client.query(sql)));
    } finally {
      client.off('notice', hear);
      client.release();
    }
    assert.strictEqual(said.length, 1);
    assert.match(said[0], /^1 device\(s\)/);
  });

  it('refuses everybody else, and a person who is not an active account of the organisation', async () => {
    for (const [who, status] of Object.entries({ netAdminA: 403, auditorA: 403, memberA: 404, adminB: 404 })) {
      assert.strictEqual((await put(who, 'node-laptop', { user_id: fx.ids[who] })).status, status, who);
    }
    // Not even for a device of their own.
    await pool.query("UPDATE nodes SET user_id = $1 WHERE id = 'node-laptop'", [fx.ids.memberA]);
    assert.strictEqual((await put('memberA', 'node-laptop', { user_id: fx.ids.ownerA })).status, 403);
    await pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [fx.ids.member2A]);
    for (const user of [fx.ids.memberB, fx.ids.member2A, 'usr-none', '', 7, undefined]) {
      assert.strictEqual((await put('adminA', 'node-laptop', { user_id: user })).status, 400, String(user));
    }
    assert.strictEqual(await personOf('node-laptop'), null);
  });

  it('tells an administrator who was named, who signed in, who counts and who may be named', async () => {
    const get = (who) =>
      request(app)
        .get('/api/nodes/node-laptop/person')
        .set({ Authorization: `Bearer ${fx.tokens[who]}` });
    assert.strictEqual((await put('ownerA', 'node-laptop', { user_id: fx.ids.memberA })).status, 200);
    const named = (await get('ownerA')).body;
    assert.strictEqual(named.assigned.id, fx.ids.memberA);
    assert.strictEqual(named.person_id, fx.ids.memberA);
    assert.ok(named.members.some((m) => m.id === fx.ids.memberA && m.username));
    assert.ok(!named.members.some((m) => m.id === fx.ids.ownerB), 'nobody of another organisation');
    assert.deepStrictEqual(Object.keys(named.members[0]).sort(), ['id', 'username']);

    await signIn('as-describe', 'node-laptop', fx.ids.ownerA);
    try {
      const both = (await get('ownerA')).body;
      assert.deepStrictEqual(
        both.signed_in.map((p) => p.id),
        [fx.ids.ownerA]
      );
      assert.strictEqual(both.person_id, null);
    } finally {
      await pool.query("DELETE FROM app_sessions WHERE id = 'as-describe'");
      await put('ownerA', 'node-laptop', { user_id: null });
    }
    assert.strictEqual((await get('ownerA')).body.assigned, null);
    for (const [who, status] of Object.entries({ netAdminA: 403, auditorA: 403, memberA: 403, adminB: 404 })) {
      assert.strictEqual((await get(who)).status, status, who);
    }
  });

  it('forgets a person whose account is suspended, and says so at once', async () => {
    await put('adminA', 'node-laptop', { user_id: fx.ids.memberA }).expect(200);
    await signIn('s1', 'node-router', fx.ids.memberA);
    const suspend = () => pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [fx.ids.memberA]);
    assert.ok(await moves(suspend));
    assert.strictEqual(await personOf('node-laptop'), null);
    assert.strictEqual(await personOf('node-router'), null);
    assert.ok(!(await moves(suspend)), 'nothing changed the second time');
  });

  it('forgets a member who is removed from the organisation, and does not take them back', async () => {
    await put('adminA', 'node-laptop', { user_id: fx.ids.member2A }).expect(200);
    await signIn('s1', 'node-router', fx.ids.member2A);
    assert.ok(await personOf('node-router'));
    const remove = () =>
      request(app)
        .delete(`/api/organizations/${org}/members/${fx.ids.member2A}`)
        .set({ Authorization: `Bearer ${fx.tokens.ownerA}` });
    assert.ok(await moves(() => remove().expect(200)));
    assert.strictEqual((await identities()).get('node-laptop'), undefined, 'the device they used is stopped');
    assert.strictEqual(await personOf('node-router'), null);
    await pool.query("UPDATE nodes SET admission_hold = NULL WHERE id = 'node-laptop'");
    assert.strictEqual(await personOf('node-laptop'), null);
    const left = await pool.query("SELECT person_user_id, person_source FROM nodes WHERE id = 'node-laptop'");
    assert.deepStrictEqual(
      left.rows[0],
      { person_user_id: null, person_source: 'assigned' },
      "nobody's until somebody says"
    );
    await put('adminA', 'node-laptop', { user_id: fx.ids.member2A }).expect(400);
    const rejoin = "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-x', $1, $2, 'member')";
    assert.ok(await moves(() => pool.query(rejoin, [fx.ids.member2A, org])));
    assert.strictEqual(await personOf('node-laptop'), null, 'the old assignment does not come back with the member');
  });

  it('counts an account that was never put in an organisation in the default one only', async () => {
    const made = await request(app)
      .post('/api/users')
      .set({ Authorization: `Bearer ${fx.tokens.superAdmin}` })
      .send({ username: 'plain', password: hex() })
      .expect(201);
    const user = made.body.user.id;
    await put('adminA', 'node-laptop', { user_id: user }).expect(400);
    const inDefault = 'node-default';
    await pool.query(
      `INSERT INTO nodes (id, user_id, name, overlay_ipv4, overlay_ipv6, public_key)
       VALUES ($1, $2, 'x', '100.64.71.20', 'fd00:71::20', $3)`,
      [inDefault, user, hex()]
    );
    assert.strictEqual(await DevicePersonService.assign(inDefault, null, user), true);
    // Put in another organisation, the account leaves the default one.
    assert.ok(await moves(() => pool.query('UPDATE users SET organization_id = $2 WHERE id = $1', [user, org])));
    assert.strictEqual(await DevicePersonService.assign(inDefault, null, user), false);
  });

  it('says at once that a device has become an exit', async () => {
    const setExit = () =>
      request(app)
        .post('/api/nodes/node-laptop/action')
        .set({ Authorization: `Bearer ${fx.tokens.adminA}` })
        .send({ action: 'set_exit' })
        .expect(200);
    assert.ok(await moves(setExit));
    assert.strictEqual((await identities()).get('node-laptop').forwards, true);
    await pool.query("UPDATE nodes SET role = 'CLIENT_ORIGIN' WHERE id = 'node-laptop'");
  });

  it('moves the version when a session changes hands or goes', async () => {
    await signIn('s1', 'node-laptop', fx.ids.memberA);
    assert.ok(await moves(() => pool.query('UPDATE app_sessions SET user_id = $1', [fx.ids.adminA])));
    assert.ok(await moves(() => pool.query("UPDATE app_sessions SET node_id = 'node-router'")));
    assert.ok(!(await moves(() => pool.query('UPDATE app_sessions SET last_used_at = NOW()'))));
    assert.ok(await moves(() => pool.query('DELETE FROM app_sessions')));
  });

  it('does not take a route over the address of a device for the device', async () => {
    const person = { person_user_id: fx.ids.memberA };
    const rows = (await pool.query("SELECT * FROM nodes WHERE id IN ('node-laptop', 'node-phone')")).rows;
    const of = async (peers) =>
      (
        await DevicePersonService.identitiesOf(
          org,
          rows.map((r) => ({ ...r, ...person })),
          peers,
          new Set(),
          () => 'node-gateway'
        )
      ).map((i) => i.node_id);
    const [laptop, phone] = ['100.64.71.2/32', '100.64.71.6/32'];
    assert.deepStrictEqual(await of([{ node_id: 'node-router', allowed_ips: [laptop, phone] }]), []);
    assert.deepStrictEqual(await of([{ node_id: 'node-gateway', allowed_ips: [laptop, phone] }]), ['node-phone']);
    const both = [
      { node_id: 'node-laptop', allowed_ips: [laptop] },
      { node_id: 'node-router', allowed_ips: [laptop] }
    ];
    assert.deepStrictEqual(await of(both), []);
  });

  it('survives a deadlock with somebody who is cutting access', async () => {
    const cut = await pool.connect();
    try {
      await cut.query('BEGIN');
      await cut.query("UPDATE mesh_epochs SET epoch = epoch + 1 WHERE name = 'netmap'");
      const assigning = put('adminA', 'node-laptop', { user_id: fx.ids.memberA }).then((res) => res);
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The assignment holds the node and waits for the epoch; this one the other way round. Either may be the victim.
      const mine = cut.query("SELECT 1 FROM nodes WHERE id = 'node-laptop' FOR UPDATE").then(
        () => cut.query('COMMIT'),
        () => cut.query('ROLLBACK')
      );
      assert.strictEqual((await assigning).status, 200);
      await mine;
    } finally {
      cut.release();
    }
    assert.deepStrictEqual(await personOf('node-laptop'), [fx.ids.memberA, 'assigned']);
  });

  it('drops a quarantined device', async () => {
    await pool.query("UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-laptop'");
    assert.ok(!(await identities()).has('node-laptop'));
    await pool.query("UPDATE nodes SET is_quarantined = FALSE WHERE id = 'node-laptop'");
  });

  it('never gives the address of a removed device to another', async () => {
    const key = nodeKey();
    const body = { public_key_hex: key, role: 'CLIENT_ORIGIN', endpoints: [], capability: { country_code: 'IT' } };
    const enrol = (k) => register(app, { ...body, public_key_hex: k }, { token: REGISTRATION_TOKEN });
    const first = await enrol(key);
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    await pool.query('DELETE FROM nodes WHERE id = $1', [first.body.assigned_node_id]);
    const second = await enrol(nodeKey());
    assert.strictEqual(second.status, 200, JSON.stringify(second.body));
    assert.notStrictEqual(second.body.overlay_ipv4, first.body.overlay_ipv4);
    assert.notStrictEqual(second.body.overlay_ipv6, first.body.overlay_ipv6);
  });
});
