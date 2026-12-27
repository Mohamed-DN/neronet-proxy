// Services (ADR 0053): who may use what runs on a device, judged where the nodes, the simulator and the previews judge.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const NetmapService = require('../services/NetmapService');
const ServiceAccess = require('../services/ServiceAccess');
const SignedDeviceList = require('../services/SignedDeviceList');

const ORG = 'org-svc';
const OTHER = 'org-svc-other';
const NAS = '100.64.40.1';
const ANNA_PHONE = '100.64.40.2';
const BRUNO_PC = '100.64.40.3';
const TV = '100.64.40.4';

describe('services', () => {
  let db;
  let pool;
  let app;
  const as = {};

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const [id, slug] of [
      [ORG, 'casa'],
      [OTHER, 'altrove']
    ]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $2, $2, 'open')`, [
        id,
        slug
      ]);
    }
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['bruno', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-svc-${name}`;
      const platformRole = role === 'admin' ? 'admin' : 'user';
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', $3, $4)`,
        [id, name === 'admin' ? 'svc-admin' : name, platformRole, org]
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
    for (const table of ['services', 'acl_policy_tests', 'acl_rules', 'compartments', 'nodes']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [[ORG, OTHER]]);
    }
    await pool.query(`UPDATE organizations SET default_policy = 'open' WHERE id = $1`, [ORG]);
    for (const [name, org, address, person] of [
      ['nas', ORG, NAS, null],
      ['anna-phone', ORG, ANNA_PHONE, 'usr-svc-anna'],
      ['bruno-pc', ORG, BRUNO_PC, 'usr-svc-bruno'],
      ['tv', ORG, TV, null],
      ['foreign', OTHER, '100.64.40.9', null]
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy, person_user_id, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, $7, 'usr-svc-admin')`,
        [`node-${name}`, org, name, address, `fd00:40::${address.split('.')[3]}`, `SvcKey-${name}`, person]
      );
    }
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const post = (path, body, who = 'admin') => request(app).post(`/api/services${path}`).set(as[who]).send(body);
  const photos = (extra = {}) => ({ node_id: 'node-nas', name: 'Photos', kind: 'web', port: 2342, ...extra });
  const person = (name, minutes = null) => ({ subject: 'user', id: `usr-svc-${name}`, minutes });
  async function make(extra) {
    const res = await post('', photos(extra));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.service.id;
  }
  /** What the simulator says, and that the compiled policies of both ends say the same. */
  async function reaches(from, to, port, protocol = 'TCP') {
    const org = (await pool.query('SELECT default_policy FROM organizations WHERE id = $1', [ORG])).rows[0];
    const { verdict } = await AclEngine.simulatePacket({
      source_ip: from,
      destination_ip: to,
      protocol,
      port,
      defaultPolicy: org.default_policy,
      organizationId: ORG
    });
    const idOf = async (ip) => (await pool.query('SELECT id FROM nodes WHERE overlay_ipv4 = $1', [ip])).rows[0].id;
    const first = (entries, peer) => {
      const hit = entries.find(
        (r) =>
          r.allowed_peer_vip === peer &&
          ['ALL', protocol].includes(r.protocol) &&
          r.port_ranges.some((p) => port >= p.start && port <= p.end)
      );
      return hit ? hit.action : 'DROP';
    };
    const out = first((await AclEngine.compilePolicyFor(await idOf(from))).outbound_rules, to);
    const into = first((await AclEngine.compilePolicyFor(await idOf(to))).inbound_rules, from);
    assert.deepStrictEqual([out, into], [verdict, verdict], 'the nodes and the simulator disagree');
    return verdict === 'ACCEPT';
  }
  const mine = async (who) => (await request(app).get('/api/services/mine').set(as[who])).body;

  it('lets in the devices of the people chosen, and nobody else, on that port only', async () => {
    await make({ access: [person('anna')] });
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), true);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), false);
    assert.strictEqual(await reaches(TV, NAS, 2342), false);
    // The network was open: every other door stays as it was.
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 22), true);
    assert.strictEqual(await reaches(NAS, BRUNO_PC, 2342), true);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342, 'UDP'), true);
  });

  it('opens the port on a network that is closed, and nothing more', async () => {
    await pool.query(`UPDATE organizations SET default_policy = 'deny' WHERE id = $1`, [ORG]);
    await make({ access: [person('anna'), { subject: 'device', id: 'node-tv', minutes: null }] });
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), true);
    assert.strictEqual(await reaches(TV, NAS, 2342), true);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), false);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 22), false);
  });

  it('keeps out who is not on the list, also when a rule accepts them', async () => {
    await make({ access: [person('anna')] });
    const everything = { source_cidr: '0.0.0.0/0', destination_cidr: '0.0.0.0/0', protocol: 'ALL' };
    await AclEngine.createRule({ ...everything, action: 'ACCEPT', priority: 1 }, { organizationId: ORG });
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), false);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), true);
  });

  it('does not open what a rule closed, and names the rule', async () => {
    const id = await make({ access: [person('anna'), { subject: 'everyone', minutes: null }] });
    const drop = { destination_cidr: `${NAS}/32`, protocol: 'TCP', port_start: 1, port_end: 5000, action: 'DROP' };
    const preview = await request(app)
      .post('/api/acl/impact')
      .set(as.admin)
      .send({ create: [{ ...drop, source_cidr: `${ANNA_PHONE}/32`, priority: 900 }] });
    const cut = preview.body.changes.find((c) => c.source.name === 'anna-phone' && c.destination.name === 'nas');
    assert.ok(cut, 'the preview of the rule must know that it cuts the service');
    assert.deepStrictEqual(
      cut.lost.map((r) => [r.port_start ?? r.start, r.port_end ?? r.end]),
      [[1, 5000]]
    );
    const ruleId = await AclEngine.createRule(
      { ...drop, source_cidr: `${ANNA_PHONE}/32`, priority: 900, description: 'Not the phone' },
      { organizationId: ORG }
    );
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
    assert.strictEqual(await reaches(TV, NAS, 2342), true);
    const [service] = (await request(app).get('/api/services').set(as.admin)).body.services;
    const [everyone, anna] = service.access;
    assert.deepStrictEqual([anna.devices, anna.devices_open], [1, 0]);
    assert.deepStrictEqual(anna.kept_out_by_rule, { id: ruleId, description: 'Not the phone' });
    assert.deepStrictEqual([everyone.devices, everyone.devices_open], [3, 2]);
    assert.strictEqual((await mine('anna')).services[0].available, false);
    assert.strictEqual((await mine('bruno')).services[0].available, true);
    // An ACCEPT judged before the DROP leaves nothing to respect.
    await AclEngine.createRule(
      { ...drop, source_cidr: `${ANNA_PHONE}/32`, action: 'ACCEPT', priority: 899 },
      { organizationId: ORG }
    );
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), true);
    assert.ok(id);
  });

  it('takes many changes at once, one after the other', async () => {
    const many = Array.from({ length: 30 }, (_, i) => post('', photos({ name: `Page ${i}`, port: 3000 + i })));
    const statuses = (await Promise.all(many)).map((res) => res.status);
    assert.deepStrictEqual([...new Set(statuses)], [201]);
  });

  it('says when a sub-network keeps a device out', async () => {
    await make({ access: [person('anna')] });
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-svc-guests', $1, 'Guests', 'guests')`,
      [ORG]
    );
    await pool.query(`UPDATE nodes SET compartment_id = 'cmp-svc-guests' WHERE id = 'node-anna-phone'`);
    const [service] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.deepStrictEqual([service.access[0].devices_open, service.access[0].other_subnet], [0, true]);
    assert.strictEqual((await mine('anna')).services[0].available, false);
  });

  it('follows the person: a device they get later comes in, one taken from them goes out', async () => {
    await make({ access: [person('anna')] });
    const version = await NetmapService.getVersion();
    await pool.query(`UPDATE nodes SET person_user_id = 'usr-svc-anna' WHERE id = 'node-tv'`);
    await pool.query(`UPDATE nodes SET person_user_id = NULL WHERE id = 'node-anna-phone'`);
    assert.strictEqual(await reaches(TV, NAS, 2342), true);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
    assert.ok((await NetmapService.getVersion()) > version);
  });

  it('forgets the access of a person who leaves, also when they come back', async () => {
    const id = await make({ access: [person('anna')], requestable: true });
    await post(`/${id}/requests`, { minutes: 60 }, 'bruno');
    for (const name of ['anna', 'bruno']) {
      await pool.query('DELETE FROM memberships WHERE user_id = $1', [`usr-svc-${name}`]);
      await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, 'member')`, [
        `mem-usr-svc-${name}`,
        `usr-svc-${name}`,
        ORG
      ]);
    }
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
    const [service] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.deepStrictEqual([service.access, service.requests], [[], []]);
  });

  it('ends an access at its time and tells the nodes', async () => {
    const id = await make({ access: [person('anna', 60), person('bruno')] });
    await pool.query(`UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second' WHERE expires_at IS NOT NULL`);
    const version = await NetmapService.getVersion();
    assert.strictEqual(await ServiceAccess.endExpired(), 1);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), true);
    const moved = await NetmapService.getVersion();
    assert.ok(moved > version);
    assert.strictEqual(await ServiceAccess.endExpired(), 0);
    assert.strictEqual(await NetmapService.getVersion(), moved);
    const log = await pool.query(
      `SELECT 1 FROM audit_events WHERE event_type = 'SERVICE_ACCESS_ENDED' AND target_id = $1`,
      [id]
    );
    assert.strictEqual(log.rowCount, 1);
  });

  it('lets a person ask, and an administrator give the time or refuse', async () => {
    const id = await make({ requestable: true });
    assert.deepStrictEqual((await mine('anna')).services, [
      { id, name: 'Photos', description: '', kind: 'web', granted: false, asked: false }
    ]);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 120, reason: 'Holiday' }, 'anna')).status, 201);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 120 }, 'anna')).body.code, 'already_asked');
    assert.strictEqual((await mine('anna')).services[0].asked, true);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);

    const [{ requests }] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.deepStrictEqual(
      requests.map((r) => [r.username, r.minutes, r.reason, r.devices]),
      [['anna', 120, 'Holiday', 1]]
    );
    assert.strictEqual((await post(`/requests/${requests[0].id}/approve`, {}, 'anna')).status, 403);
    assert.strictEqual((await post(`/requests/${requests[0].id}/approve`, {}, 'stranger')).status, 404);
    assert.strictEqual((await post(`/requests/${requests[0].id}/approve`, {})).status, 200);
    assert.strictEqual((await post(`/requests/${requests[0].id}/approve`, {})).status, 404);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), true);
    const [granted] = (await mine('anna')).services;
    const left = new Date(granted.expires_at) - Date.now();
    assert.ok(left > 118 * 60_000 && left <= 120 * 60_000);
    assert.deepStrictEqual([granted.host, granted.port, granted.needs_device], ['photos.casa.neronet', 2342, false]);

    await post(`/${id}/requests`, { minutes: 60 }, 'bruno');
    const [again] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.strictEqual((await post(`/requests/${again.requests[0].id}/deny`, {})).status, 200);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), false);
  });

  it('answers who asked when a group or everybody lets them in', async () => {
    const id = await make({ requestable: true });
    const other = await make({ requestable: true, name: 'Films', port: 2343 });
    const waiting = async () =>
      (await request(app).get('/api/services').set(as.admin)).body.services
        .flatMap((s) => s.requests.map((r) => `${s.name}: ${r.username}`))
        .sort();
    for (const who of ['anna', 'bruno']) {
      for (const service of [id, other]) {
        assert.strictEqual((await post(`/${service}/requests`, { minutes: 60 }, who)).status, 201);
      }
    }
    const made = await request(app).post('/api/groups').set(as.admin).send({ name: 'Family', members: [] });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const group = made.body.group.id;
    assert.strictEqual((await post(`/${id}/access`, { subject: 'group', id: group, minutes: null })).status, 201);
    assert.strictEqual((await waiting()).length, 4, 'nobody is in it yet');
    const added = await request(app)
      .post(`/api/groups/${group}/members`)
      .set(as.admin)
      .send({ members: [{ user_id: 'usr-svc-anna' }] });
    assert.strictEqual(added.status, 201, JSON.stringify(added.body));
    assert.deepStrictEqual(await waiting(), ['Films: anna', 'Films: bruno', 'Photos: bruno']);
    assert.strictEqual((await post(`/${other}/access`, { subject: 'everyone', minutes: null })).status, 201);
    assert.deepStrictEqual(await waiting(), ['Photos: bruno']);
  });

  const back = (id, who) => request(app).delete(`/api/services/${id}/requests`).set(as[who]);
  const waitingNow = async () => (await request(app).get('/api/services').set(as.admin)).body.services[0].requests;

  it('lets an administrator in at once, for the time chosen, without a request', async () => {
    const id = await make({ requestable: true });
    assert.strictEqual((await mine('admin')).services[0].at_once, true);
    assert.strictEqual((await mine('anna')).services[0].at_once, undefined);
    const res = await post(`/${id}/requests`, { minutes: 120 });
    assert.deepStrictEqual([res.status, res.body], [201, { status: 'approved' }]);
    const [granted] = (await mine('admin')).services;
    assert.strictEqual(granted.granted, true);
    const left = new Date(granted.expires_at) - Date.now();
    assert.ok(left > 118 * 60_000 && left <= 120 * 60_000);
    assert.deepStrictEqual(await waitingNow(), []);
    const rows = await pool.query('SELECT 1 FROM service_requests WHERE service_id = $1', [id]);
    assert.strictEqual(rows.rowCount, 0);
    // A member asks, as before.
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 120 }, 'anna')).body.status, 'pending');
    assert.strictEqual((await mine('anna')).services[0].granted, false);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
  });

  it('lets who asked take back their own waiting request, and nobody else', async () => {
    const id = await make({ requestable: true });
    await post(`/${id}/requests`, { minutes: 60 }, 'anna');
    for (const other of ['bruno', 'admin', 'stranger']) {
      const res = await back(id, other);
      assert.deepStrictEqual([res.status, res.body.code], [404, 'no_such_request'], other);
    }
    assert.strictEqual((await waitingNow()).length, 1);
    const [{ id: requestId }] = await waitingNow();
    assert.strictEqual((await back(id, 'anna')).status, 200);
    assert.deepStrictEqual(await waitingNow(), []);
    assert.deepStrictEqual((await mine('anna')).services[0], {
      id,
      name: 'Photos',
      description: '',
      kind: 'web',
      granted: false,
      asked: false
    });
    assert.strictEqual((await post(`/requests/${requestId}/approve`, {})).status, 404);
    assert.strictEqual((await back(id, 'anna')).status, 404);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 60 }, 'anna')).status, 201);
  });

  it('tells who asked that the answer was no, until they ask again or are let in', async () => {
    const id = await make({ requestable: true });
    const refuse = async () => {
      await post(`/${id}/requests`, { minutes: 60 }, 'anna');
      const [{ id: requestId }] = await waitingNow();
      assert.strictEqual((await post(`/requests/${requestId}/deny`, {})).status, 200);
    };
    await refuse();
    assert.strictEqual((await mine('anna')).services[0].refused, true);
    assert.strictEqual((await mine('bruno')).services[0].refused, undefined);
    await post(`/${id}/requests`, { minutes: 60 }, 'anna');
    const [again] = (await mine('anna')).services;
    assert.deepStrictEqual([again.asked, again.refused], [true, undefined]);
    await back(id, 'anna');
    await refuse();
    const given = await post(`/${id}/access`, person('anna'));
    await request(app).delete(`/api/services/${id}/access/${given.body.access.id}`).set(as.admin);
    assert.strictEqual((await mine('anna')).services[0].refused, undefined);
    // No longer to be asked for: nothing of it is told any more.
    await refuse();
    await request(app).put(`/api/services/${id}`).set(as.admin).send({ requestable: false });
    assert.deepStrictEqual((await mine('anna')).services, []);
  });

  it('counts what was taken back towards what one person may ask in a day', async () => {
    const id = await make({ requestable: true });
    for (let i = 0; i < 30; i++) {
      await pool.query(
        `INSERT INTO service_requests (id, service_id, user_id, minutes, status)
         VALUES ($1, $2, 'usr-svc-anna', 60, 'withdrawn')`,
        [`srq-old-${i}`, id]
      );
    }
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 60 }, 'anna')).body.code, 'too_many_requests');
    await pool.query(`UPDATE service_requests SET created_at = NOW() - INTERVAL '2 days' WHERE service_id = $1`, [id]);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 60 }, 'anna')).status, 201);
  });

  it('shows a person nothing about a service they may not use or ask for', async () => {
    const id = await make({ access: [person('anna')] });
    assert.deepStrictEqual((await mine('bruno')).services, []);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 60 }, 'bruno')).status, 404);
    assert.strictEqual((await request(app).get('/api/services').set(as.bruno)).status, 403);
    assert.strictEqual((await request(app).get('/api/services').set(as.auditor)).status, 200);
    assert.strictEqual((await post('', photos({ port: 1 }), 'auditor')).status, 403);
    assert.strictEqual((await post('', photos({ port: 1 }), 'bruno')).status, 403);
  });

  it('says when the access of a person opens no device of theirs', async () => {
    await pool.query(`UPDATE nodes SET person_user_id = NULL WHERE id = 'node-anna-phone'`);
    await make({ access: [person('anna')] });
    assert.strictEqual((await mine('anna')).services[0].needs_device, true);
    const [service] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.strictEqual(service.access[0].devices, 0);
  });

  it('keeps organisations apart', async () => {
    const id = await make({});
    assert.strictEqual((await post('', photos({ node_id: 'node-foreign' }))).status, 404);
    assert.strictEqual(
      (await post(`/${id}/access`, { subject: 'device', id: 'node-foreign', minutes: null })).status,
      404
    );
    assert.strictEqual((await post(`/${id}/access`, person('stranger'))).status, 404);
    assert.strictEqual((await post(`/${id}/access`, person('anna'), 'stranger')).status, 404);
    assert.strictEqual((await request(app).delete(`/api/services/${id}`).set(as.stranger)).status, 404);
    assert.strictEqual((await request(app).put(`/api/services/${id}`).set(as.stranger).send({ port: 1 })).status, 404);
    assert.deepStrictEqual((await request(app).get('/api/services').set(as.stranger)).body.services, []);
  });

  it('does not tell of a device in a hidden sub-network', async () => {
    const id = await make({ requestable: true });
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-svc-hidden', $1, 'Vault', 'vault', TRUE)`,
      [ORG]
    );
    await pool.query(`UPDATE nodes SET compartment_id = 'cmp-svc-hidden' WHERE id = 'node-nas'`);
    assert.deepStrictEqual((await request(app).get('/api/services').set(as.admin)).body.services, []);
    assert.deepStrictEqual((await mine('anna')).services, []);
    assert.strictEqual((await post('', photos({ port: 9 }))).status, 404);
    assert.strictEqual((await post(`/${id}/access`, person('anna'))).status, 404);
    assert.strictEqual((await post(`/${id}/requests`, { minutes: 60 }, 'anna')).status, 404);
  });

  it('says nothing of a device in a hidden sub-network, whomever the access is for', async () => {
    const id = await make({ access: [person('anna')] });
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-svc-hidden', $1, 'Vault', 'vault', TRUE)`,
      [ORG]
    );
    await pool.query(`UPDATE nodes SET compartment_id = 'cmp-svc-hidden' WHERE id = 'node-anna-phone'`);
    const seen = async () => {
      const [{ access }] = (await request(app).get('/api/services').set(as.admin)).body.services;
      return access.map((a) => [a.subject, a.devices, a.other_subnet]);
    };
    assert.deepStrictEqual(await seen(), [['user', 0, false]]);
    const all = (await pool.query('SELECT COUNT(*)::int AS n FROM nodes WHERE organization_id = $1', [ORG])).rows[0].n;
    await post(`/${id}/access`, { subject: 'everyone', minutes: null }).expect(201);
    const everyone = (await seen()).find(([subject]) => subject === 'everyone');
    // Neither the server that offers it nor the hidden phone.
    assert.deepStrictEqual(everyone.slice(1), [all - 2, false]);
  });

  it('refuses a change that breaks a policy test, and writes nothing', async () => {
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('apt-svc', $1, $2, $3, 'TCP', 2342, 'ACCEPT')`,
      [ORG, BRUNO_PC, NAS]
    );
    const version = await NetmapService.getVersion();
    const refused = await post('', photos({ access: [person('anna')] }));
    assert.deepStrictEqual([refused.status, refused.body.error], [409, 'policy_tests_failed']);
    assert.strictEqual((await pool.query('SELECT 1 FROM services WHERE organization_id = $1', [ORG])).rowCount, 0);
    assert.strictEqual(await NetmapService.getVersion(), version);
    const id = await make({ access: [person('bruno')] });
    const [{ access }] = (await request(app).get('/api/services').set(as.admin)).body.services;
    const withdrawn = await request(app).delete(`/api/services/${id}/access/${access[0].id}`).set(as.admin);
    assert.strictEqual(withdrawn.status, 409);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), true);
  });

  it('gives a new end to who is already in, and takes an access away', async () => {
    const id = await make({ access: [person('anna')] });
    const again = await post(`/${id}/access`, person('anna', 60));
    assert.ok(again.body.access.expires_at);
    const [{ access }] = (await request(app).get('/api/services').set(as.admin)).body.services;
    assert.strictEqual(access.length, 1);
    await request(app).delete(`/api/services/${id}/access/${access[0].id}`).set(as.admin).expect(200);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 2342), false);
    await post(`/${id}/access`, { subject: 'everyone', minutes: null });
    assert.strictEqual(await reaches(TV, NAS, 2342), true);
    await request(app).delete(`/api/services/${id}`).set(as.admin).expect(200);
    assert.strictEqual(
      await reaches(ANNA_PHONE, NAS, 2342),
      true,
      'without the service the open network is open again'
    );
  });

  it('moves with an edit and refuses two services on one port', async () => {
    const id = await make({ access: [person('anna')] });
    assert.strictEqual((await post('', photos({ name: 'Twin' }))).body.code, 'port_has_service');
    await request(app).put(`/api/services/${id}`).set(as.admin).send({ port: 8080 }).expect(200);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 2342), true);
    assert.strictEqual(await reaches(BRUNO_PC, NAS, 8080), false);
    assert.strictEqual(await reaches(ANNA_PHONE, NAS, 8080), true);
  });

  it('refuses what is not a service', async () => {
    for (const wrong of [
      { port: 0 },
      { port: 65536 },
      { port: '80' },
      { port: undefined },
      { name: '' },
      { name: '\u200b' },
      { name: ['x'] },
      { kind: 'toString' },
      { protocol: 'ICMP' },
      { description: 'a\u0000b' },
      { requestable: 'yes' },
      { access: 'anna' },
      { access: [null] },
      { access: [{ subject: 'user', id: 'usr-svc-anna' }] },
      { access: [person('anna', 14)] },
      { access: [person('anna', 60.5)] },
      { access: [{ subject: 'device', id: 'node-nas', minutes: null }] },
      { node_id: null }
    ]) {
      const res = await post('', photos(wrong));
      assert.strictEqual(res.status, 400, `${JSON.stringify(wrong)} gave ${res.status}`);
    }
    const id = await make({ requestable: true });
    for (const minutes of [null, 0, 43201, '60']) {
      assert.strictEqual((await post(`/${id}/requests`, { minutes }, 'anna')).status, 400);
    }
    assert.strictEqual((await request(app).put(`/api/services/${id}`).set(as.admin).send({ port: null })).status, 400);
  });

  it('tells the device whose screen is shared who may ask, and no other device', async () => {
    const screenOf = async (node) => (await NetmapService.buildNetmap(`node-${node}`)).self.shared_screen;
    assert.strictEqual(await screenOf('nas'), undefined);
    // A desktop of another kind, and something else on the port, are not a screen of ours.
    await make({ name: 'Windows', kind: 'desktop', port: 3389, access: [person('anna')] });
    const other = await make({ name: 'Page', kind: 'web', port: 7610, access: [person('anna')] });
    assert.strictEqual(await screenOf('nas'), undefined);
    await request(app).delete(`/api/services/${other}`).set(as.admin);

    const id = await make({ name: 'Screen', kind: 'desktop', port: 7610 });
    const link = async () =>
      (await request(app).get('/api/services/mine').set(as.anna)).body.services.find((s) => s.id === id).host;
    const nobody = await screenOf('nas');
    assert.deepStrictEqual([nobody.people, nobody.devices], [[], []]);
    // Real keys: a device without one is in no table of who is who.
    for (const [i, name] of ['anna-phone', 'bruno-pc', 'tv'].entries()) {
      await pool.query('UPDATE nodes SET public_key = $2 WHERE id = $1', [`node-${name}`, `a${i}`.repeat(32)]);
    }
    const before = await NetmapService.getVersion();
    assert.strictEqual((await post(`/${id}/access`, person('anna'))).status, 201);
    assert.ok((await NetmapService.getVersion()) > before);
    // The device of somebody is not a person: the question could not say who is asking.
    assert.strictEqual((await post(`/${id}/access`, { subject: 'device', id: 'node-tv', minutes: null })).status, 201);
    assert.deepStrictEqual(await screenOf('nas'), {
      name: await link(),
      people: [{ id: 'usr-svc-anna', name: 'anna' }],
      devices: [{ id: 'node-anna-phone', name: 'anna-phone' }]
    });
    for (const node of ['anna-phone', 'tv', 'foreign']) assert.strictEqual(await screenOf(node), undefined);

    await pool.query(`UPDATE users SET status = 'suspended' WHERE id = 'usr-svc-anna'`);
    try {
      assert.deepStrictEqual((await screenOf('nas')).people, []);
    } finally {
      await pool.query(`UPDATE users SET status = 'active' WHERE id = 'usr-svc-anna'`);
    }
    assert.strictEqual((await post(`/${id}/access`, { subject: 'everyone', minutes: null })).status, 201);
    const everyone = (await screenOf('nas')).people.map((p) => p.id);
    assert.deepStrictEqual(
      everyone,
      ['admin', 'anna', 'auditor', 'bruno'].map((n) => `usr-svc-${n}`)
    );

    // What the shared computer may not know of, it does not learn this way.
    const devices = async () => (await screenOf('nas')).devices.map((d) => d.name);
    assert.deepStrictEqual(await devices(), ['anna-phone', 'bruno-pc']);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-svc-vault', $1, 'Vault', 'vault', TRUE)`,
      [ORG]
    );
    await pool.query(`UPDATE nodes SET compartment_id = 'cmp-svc-vault' WHERE id = 'node-bruno-pc'`);
    assert.deepStrictEqual(await devices(), ['anna-phone']);
    await pool.query(`UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-anna-phone'`);
    assert.deepStrictEqual(await devices(), []);
    await pool.query(`UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-nas'`);
    assert.strictEqual(await screenOf('nas'), undefined);
  });

  it('counts its rules in the preview of a rule change', async () => {
    await make({ access: [person('anna')] });
    const res = await request(app)
      .post('/api/acl/impact')
      .set(as.admin)
      .send({
        create: [{ source_cidr: `${BRUNO_PC}/32`, destination_cidr: `${NAS}/32`, protocol: 'TCP', action: 'DROP' }]
      });
    const [lost] = res.body.changes.filter((c) => c.source.name === 'bruno-pc' && c.destination.name === 'nas');
    const ranges = lost.lost
      .filter((r) => r.protocol === 'TCP')
      .map((r) => [r.port_start ?? r.start, r.port_end ?? r.end]);
    assert.deepStrictEqual(ranges, [
      [0, 2341],
      [2343, 65535]
    ]);
    const rules = (await request(app).get('/api/acl/rules').set(as.admin)).body;
    assert.deepStrictEqual([rules.rules, rules.policy_is_open], [[], true]);
  });

  describe('names', () => {
    const namesOf = async (name) => {
      const { dns } = await NetmapService.buildNetmap(`node-${name}`);
      return (dns.services || []).map((s) => `${s.name} ${s.address} ${s.protocol} ${s.port}`);
    };
    const code = (res) => [res.status, res.body.code];
    const rename = (id, body) => request(app).put(`/api/services/${id}`).set(as.admin).send(body);

    beforeEach(async () => {
      await pool.query('DELETE FROM resting_service_names');
      // A document names only devices with a real key.
      await pool.query("UPDATE nodes SET public_key = encode(sha256(id::bytea), 'hex') WHERE id LIKE 'node-%'");
    });

    it('gives every service one, which comes, changes and goes with it, only to those who may open it', async () => {
      const id = await make({ name: 'Nero FS', kind: 'files_smb', port: 445, access: [person('anna')] });
      assert.deepStrictEqual(await namesOf('anna-phone'), [`nero-fs.casa.neronet ${NAS} TCP 445`]);
      assert.deepStrictEqual(await namesOf('nas'), [`nero-fs.casa.neronet ${NAS} TCP 445`]);
      for (const other of ['bruno-pc', 'tv', 'foreign']) assert.deepStrictEqual(await namesOf(other), [], other);
      assert.strictEqual((await mine('anna')).services[0].host, 'nero-fs.casa.neronet');

      // What it is called in the console and what people type are two things.
      assert.strictEqual((await rename(id, { name: 'Photos of us' })).status, 200);
      assert.deepStrictEqual(await namesOf('anna-phone'), [`nero-fs.casa.neronet ${NAS} TCP 445`]);
      assert.strictEqual((await rename(id, { dns_label: 'Foto' })).body.service.dns_label, 'foto');
      assert.deepStrictEqual(await namesOf('anna-phone'), [`foto.casa.neronet ${NAS} TCP 445`]);

      await request(app).delete(`/api/services/${id}`).set(as.admin);
      assert.deepStrictEqual(await namesOf('anna-phone'), []);
    });

    describe('with an address of its own', () => {
      const knows = (...names) =>
        pool.query("UPDATE nodes SET node_capabilities = '{service-address-v1}' WHERE id = ANY($1)", [
          names.map((n) => `node-${n}`)
        ]);
      const addressesOf = async (name) =>
        ((await NetmapService.buildNetmap(`node-${name}`)).dns.services || []).map((s) => [
          s.at,
          s.at_port,
          s.address,
          s.port
        ]);

      it('is told to who may open it, once both ends know what it is', async () => {
        await make({ name: 'Files', port: 445, access: [person('anna')] });
        assert.deepStrictEqual(await addressesOf('anna-phone'), [[undefined, undefined, NAS, 445]]);
        await knows('anna-phone');
        assert.deepStrictEqual(await addressesOf('anna-phone'), [[undefined, undefined, NAS, 445]]);
        await knows('nas');
        const [[at, ...rest]] = await addressesOf('anna-phone');
        assert.match(at, /^100\.127\./);
        assert.deepStrictEqual(rest, [445, NAS, 445]);
        assert.deepStrictEqual(await addressesOf('nas'), [[at, 445, NAS, 445]]);
        assert.deepStrictEqual(await addressesOf('bruno-pc'), []);
      });

      it('lets two things at home use the port people expect', async () => {
        const id = await make({ name: 'Files', port: 445, access: [person('anna')] });
        const other = await make({ name: 'Old files', port: 4451, access: [person('anna')] });
        await pool.query("UPDATE services SET lan_host = '192.168.1.9', lan_port = 445 WHERE id = $1", [other]);
        const ports = async () => (await mine('anna')).services.map((s) => s.port);
        assert.deepStrictEqual(await ports(), [445, 4451]);
        await knows('nas', 'anna-phone');
        assert.deepStrictEqual(await ports(), [445, 445]);
        const told = await addressesOf('anna-phone');
        assert.deepStrictEqual(
          told.map(([, ...rest]) => rest),
          [
            [445, NAS, 445],
            [445, NAS, 4451]
          ]
        );
        assert.notStrictEqual(told[0][0], told[1][0]);
        // The simulator asks the rules about the device behind the address.
        const simulate = (source, port, destination = told[1][0]) =>
          AclEngine.simulatePacket({
            source_ip: source,
            destination_ip: destination,
            protocol: 'TCP',
            port,
            organizationId: ORG
          });
        assert.strictEqual((await simulate(ANNA_PHONE, 445)).verdict, 'ACCEPT');
        assert.strictEqual((await simulate(BRUNO_PC, 445)).verdict, 'DROP');
        assert.strictEqual((await simulate(ANNA_PHONE, 4451)).verdict, 'DROP');
        assert.strictEqual((await simulate(ANNA_PHONE, 445, '100.127.200.200')).verdict, 'DROP');
        assert.ok(id);
      });

      it('gives people the address of the shared folder itself', async () => {
        const id = await make({ kind: 'files_smb', port: 445, folder: '\\\\NeroFS\\foto\\', access: [person('anna')] });
        const change = (body) => request(app).put(`/api/services/${id}`).set(as.admin).send(body);
        const seen = async () =>
          (await request(app).get('/api/services/mine').set(as.anna)).body.services.find((s) => s.id === id).folder;
        assert.strictEqual(await seen(), 'NeroFS/foto');
        for (const folder of ['a:b', '..', 'NeroFS/../x', 7, 'x'.repeat(201)]) {
          const res = await change({ folder });
          assert.deepStrictEqual([res.status, res.body.code], [400, 'invalid_folder'], String(folder));
        }
        assert.strictEqual((await change({ name: 'Files again' })).body.service.folder, 'NeroFS/foto');
        assert.strictEqual((await change({ folder: '' })).body.service.folder, undefined);
        assert.strictEqual((await change({ folder: 'NeroFS' })).status, 200);
        // One that becomes something else has no folder any more, and cannot get one.
        assert.strictEqual((await change({ kind: 'files_nfs' })).body.service.folder, undefined);
        assert.strictEqual((await change({ folder: 'NeroFS' })).body.code, 'invalid_folder');
      });

      it('tells the gateways the address at home, for what an administrator chose and nothing else', async () => {
        const homes = async (name) =>
          ((await NetmapService.buildNetmap(`node-${name}`)).dns.services || []).map((s) => [s.home, s.port]);
        await pool.query("UPDATE nodes SET lan_networks = '{192.168.1.0/24}' WHERE id = 'node-nas'");
        const thing = { kind: 'files_smb', port: undefined, lan_host: '192.168.1.178', lan_port: 445 };
        const id = await make({ ...thing, name: 'Files', access: [person('anna')] });
        await knows('nas', 'anna-phone', 'bruno-pc');
        assert.deepStrictEqual(await homes('anna-phone'), [[undefined, 445]], 'off until somebody turns it on');
        const change = (body, who, service = id) =>
          request(app)
            .put(`/api/services/${service}`)
            .set(as[who || 'admin'])
            .send(body);
        assert.strictEqual((await change({ home_address: true }, 'anna')).status, 403);
        const on = await change({ home_address: true });
        assert.strictEqual(on.body.service.home_address, true, JSON.stringify(on.body));
        assert.deepStrictEqual(await homes('anna-phone'), [[undefined, 445]], 'the node does not know what it means');
        await pool.query(
          `UPDATE nodes SET node_capabilities = array_append(node_capabilities, 'service-home-address-v1')
            WHERE organization_id = $1`,
          [ORG]
        );
        assert.deepStrictEqual(await homes('anna-phone'), [['192.168.1.178:445', 445]]);
        assert.deepStrictEqual(await homes('bruno-pc'), [], 'who may not open it');

        // A second home can have the same address: a phone has one way there.
        const second = await make({ ...thing, name: 'Other files' });
        const refused = await change({ home_address: true }, 'admin', second);
        assert.deepStrictEqual([refused.status, refused.body.code], [409, 'home_address_taken']);
        assert.strictEqual((await change({ lan_port: 446, home_address: true }, 'admin', second)).status, 200);

        // The owner signs both for their device, once every node that checks the list knows what they are (ADR 0047).
        const signed = async () => {
          const out = await SignedDeviceList.exportFor(ORG);
          return [out.devices.filter((d) => d.homes).map((d) => [d.node_id, d.homes]), out.home_addresses_wait_for];
        };
        const ports = new Map(
          (await request(app).get('/api/services').set(as.admin)).body.services.map((s) => [s.id, s.port])
        );
        const files = { at: '192.168.1.178:445', port: ports.get(id) };
        const both = [['node-nas', [files, { at: '192.168.1.178:446', port: ports.get(second) }]]];
        assert.deepStrictEqual(await signed(), [both, []]);
        const announce = (capability) =>
          pool.query(
            "UPDATE nodes SET node_capabilities = array_append(node_capabilities, $1) WHERE id = 'node-bruno-pc'",
            [capability]
          );
        await announce('signed-membership-v1');
        const { rows: pc } = await pool.query("SELECT name FROM nodes WHERE id = 'node-bruno-pc'");
        assert.deepStrictEqual(await signed(), [[], [pc[0].name]]);
        await announce('signed-home-addresses-v1');
        assert.deepStrictEqual(await signed(), [[], [pc[0].name]], 'that one reads no ports');
        await announce('signed-home-addresses-v2');
        assert.deepStrictEqual(await signed(), [both, []]);
        // An address that no node would take for one of a home stays off, or they would refuse the whole list.
        await pool.query("UPDATE services SET lan_host = '192.0.2.9' WHERE id = $1", [second]);
        assert.deepStrictEqual((await signed())[0], [['node-nas', [files]]]);

        // The page says when the list that is here does not have it.
        const again = async () => {
          const { services: all } = (await request(app).get('/api/services').set(as.admin)).body;
          return [id, second].map((one) => all.find((s) => s.id === one).sign_again);
        };
        assert.deepStrictEqual(await again(), [undefined, undefined], 'nobody uses a list');
        const upload = (homes, serial, routes = undefined, more = []) => {
          const list = { organization: ORG, serial, devices: [{ node_id: 'node-nas', homes, routes }, ...more] };
          const payload = Buffer.from(JSON.stringify(list)).toString('base64');
          return SignedDeviceList.put(
            ORG,
            JSON.stringify({ context: 'neronet/membership/v1', payload, signatures: [{}] }),
            { id: null, username: 'x' }
          );
        };
        await upload([files], 1);
        assert.deepStrictEqual(await again(), [undefined, { waits: [] }]);
        await upload([{ ...files, at: '192.168.1.7:445' }], 2);
        assert.deepStrictEqual(await again(), [{ waits: [] }, { waits: [] }]);
        // The network around it may be signed for the device, but not where the address is signed for another one.
        await upload([], 3, ['fd00::/8', '192.168.1.0/24']);
        assert.deepStrictEqual((await again())[0], undefined);
        await upload([], 4, ['192.168.1.0/24'], [{ node_id: 'node-other', homes: [files] }]);
        assert.deepStrictEqual((await again())[0], { waits: [] });
        // The devices to update are named, but not to who may not know of them.
        await pool.query(
          "UPDATE nodes SET node_capabilities = array_remove(node_capabilities, 'signed-home-addresses-v2') WHERE id = 'node-bruno-pc'"
        );
        assert.deepStrictEqual((await again())[0], { waits: [pc[0].name] });
        await pool.query(
          `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-svc-unseen', $1, 'Vault', 'vault', TRUE)`,
          [ORG]
        );
        await pool.query("UPDATE nodes SET compartment_id = 'cmp-svc-unseen' WHERE id = 'node-bruno-pc'");
        assert.deepStrictEqual((await again())[0], { waits: [] });
        await SignedDeviceList.remove(ORG, { id: null, username: 'x' });

        const plain = await make({ name: 'Here', port: 80 });
        assert.strictEqual((await change({ home_address: true }, 'admin', plain)).status, 400);
        assert.strictEqual((await change({ home_address: 'yes' })).status, 400);
        assert.strictEqual((await post('', photos({ port: 81, home_address: true }))).status, 400);
        // Renaming it changes nothing, and it can be turned off.
        assert.strictEqual((await change({ name: 'My files' })).body.service.home_address, true);
        const { services } = (await request(app).get('/api/services').set(as.admin)).body;
        assert.deepStrictEqual(services.find((s) => s.id === id).home_address_waits, []);
        await change({ home_address: false });
        assert.deepStrictEqual(await homes('anna-phone'), [[undefined, 445]]);
      });

      it('sends every person to the port that their own devices know', async () => {
        const id = await make({ name: 'Old files', port: 4451, access: [person('anna')] });
        await pool.query("UPDATE services SET lan_host = '192.168.1.9', lan_port = 445 WHERE id = $1", [id]);
        const seen = async () => (await mine('anna')).services.map((s) => [s.host, s.port])[0];
        const NAME = 'old-files.casa.neronet';
        const DEVICE = 'nas.casa.neronet';
        const gateway = (name, ...capabilities) =>
          pool.query(
            "UPDATE nodes SET profile_gateway_endpoint = 'gw:51820', node_capabilities = $2 WHERE id = 'node-' || $1",
            [name, ['service-names-v1', ...capabilities]]
          );

        // An old computer beside a new gateway, which has nothing to say to it.
        await knows('nas');
        await gateway('tv', 'service-address-v1');
        assert.deepStrictEqual(await seen(), [DEVICE, 4451]);
        // A new one beside an old gateway.
        await knows('anna-phone');
        await gateway('tv');
        assert.deepStrictEqual(await seen(), [NAME, 445]);

        // A store app knows what its gateway knows.
        await pool.query(
          "UPDATE nodes SET device_kind = 'profile', gateway_node_id = 'node-tv', node_capabilities = '{}' WHERE id = 'node-anna-phone'"
        );
        assert.deepStrictEqual(await seen(), [DEVICE, 4451]);
        await gateway('tv', 'service-address-v1');
        assert.deepStrictEqual(await seen(), [NAME, 445]);

        // One device knows and one does not: the name of the device means the same to both.
        await pool.query("UPDATE nodes SET person_user_id = 'usr-svc-anna' WHERE id = 'node-bruno-pc'");
        assert.deepStrictEqual(await seen(), [DEVICE, 4451]);
        // One that is blocked gets no names, so what it knows does not count.
        await pool.query("UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-bruno-pc'");
        assert.deepStrictEqual(await seen(), [NAME, 445]);
        await pool.query("UPDATE nodes SET is_quarantined = FALSE WHERE id = 'node-bruno-pc'");
        await knows('bruno-pc');
        assert.deepStrictEqual(await seen(), [NAME, 445]);

        // Nobody's devices are known: what the gateways know counts.
        await pool.query("UPDATE nodes SET person_user_id = NULL WHERE id IN ('node-anna-phone', 'node-bruno-pc')");
        await post(`/${id}/access`, { subject: 'everyone', minutes: null });
        assert.deepStrictEqual(await seen(), [NAME, 445]);
        await gateway('tv');
        assert.deepStrictEqual(await seen(), [DEVICE, 4451]);
      });

      it('gives an old device no name that would open another service there', async () => {
        const access = [person('anna')];
        const second = await make({ name: 'Second files', port: 4451, access });
        await pool.query("UPDATE services SET lan_host = '192.168.1.9', lan_port = 445 WHERE id = $1", [second]);
        await make({ name: 'First files', port: 445, access });
        const names = async () => {
          const { rows } = await pool.query("SELECT * FROM nodes WHERE id = 'node-anna-phone'");
          const all = await pool.query('SELECT id, overlay_ipv4 FROM nodes WHERE organization_id = $1', [ORG]);
          return (
            await require('../services/ServiceNames').namesFor(
              { ...rows[0], search_domain: null, org_slug: 'casa' },
              new Set(all.rows.map((n) => n.overlay_ipv4)),
              new Set(all.rows.map((n) => n.id))
            )
          ).map((n) => [n.name.split('.')[0], n.at ? n.at_port : n.port]);
        };
        // Port 445 of the second one's name would be the first one, for whoever takes the port the page of a new one says.
        assert.deepStrictEqual(await names(), [
          ['first-files', 445],
          ['second-files', 4451]
        ]);
        await knows('nas');
        assert.deepStrictEqual(await names(), [['first-files', 445]]);
        await knows('anna-phone');
        assert.deepStrictEqual(await names(), [
          ['first-files', 445],
          ['second-files', 445]
        ]);
      });

      it('forgets the addresses that have rested, when it gives the next', async () => {
        await pool.query("INSERT INTO resting_service_addresses VALUES ('100.127.9.9', NOW() - INTERVAL '1 day')");
        await make({ name: 'Files', port: 445 });
        const { rowCount } = await pool.query("SELECT 1 FROM resting_service_addresses WHERE address = '100.127.9.9'");
        assert.strictEqual(rowCount, 0);
      });

      it('says nothing of an address in a hidden sub-network, also when that is the first of all', async () => {
        const id = await make({ name: 'Files', port: 445 });
        const at = (await pool.query('SELECT HOST(mesh_address) AS at FROM services WHERE id = $1', [id])).rows[0].at;
        const behind = (sight) => require('../services/ServiceNames').deviceBehind(at, ORG, sight, pool);
        assert.ok(await behind('standard'));
        await pool.query(
          `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-' || $1, $1, 'Main', 'main', TRUE)
             ON CONFLICT (id) DO UPDATE SET is_hidden = TRUE`,
          [ORG]
        );
        await pool.query("UPDATE nodes SET compartment_id = NULL WHERE id = 'node-nas'");
        assert.strictEqual(await behind('standard'), null);
        assert.ok(await behind('root'));
      });

      it('keeps it, and leaves it to nobody for a while when it goes', async () => {
        const at = async (id) =>
          (await pool.query('SELECT HOST(mesh_address) AS at FROM services WHERE id = $1', [id])).rows[0].at;
        const id = await make({ name: 'Files', port: 445 });
        const first = await at(id);
        await rename(id, { name: 'Other files', port: 446 });
        assert.strictEqual(await at(id), first);
        await request(app).delete(`/api/services/${id}`).set(as.admin);
        // Even when it is the next one again.
        const again = "SELECT setval('service_address_seq', $1::inet - '100.127.0.0'::inet, FALSE)";
        await pool.query(again, [first]);
        assert.notStrictEqual(await at(await make({ name: 'Mail', port: 25 })), first);
        await pool.query('UPDATE resting_service_addresses SET until = NOW()');
        await pool.query(again, [first]);
        assert.strictEqual(await at(await make({ name: 'Chat', port: 80 })), first);
      });
    });

    it('keeps it from who a rule, a sub-network or a block stops', async () => {
      await make({ access: [{ subject: 'everyone', minutes: null }] });
      const drop = { source_cidr: `${TV}/32`, destination_cidr: `${NAS}/32`, protocol: 'TCP', action: 'DROP' };
      await AclEngine.createRule({ ...drop, priority: 900 }, { organizationId: ORG });
      assert.deepStrictEqual(await namesOf('tv'), []);
      await pool.query(
        `INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-names', $1, 'names', 'names')`,
        [ORG]
      );
      await pool.query(`UPDATE nodes SET compartment_id = 'cmp-names' WHERE id = 'node-bruno-pc'`);
      assert.deepStrictEqual(await namesOf('bruno-pc'), []);
      assert.strictEqual((await namesOf('anna-phone')).length, 1);
      await pool.query(`UPDATE nodes SET is_quarantined = TRUE WHERE id = 'node-nas'`);
      assert.deepStrictEqual(await namesOf('anna-phone'), []);
    });

    it('never gives one that belongs to something else, or that computers look for by themselves', async () => {
      // A name made from another takes a number; one that somebody chose is refused.
      assert.strictEqual((await post('', photos({ name: 'nas' }))).body.service.dns_label, 'nas-2');
      const chosen = (dns_label, port) => post('', photos({ dns_label, port }));
      assert.deepStrictEqual(code(await chosen('TV', 1)), [409, 'dns_name_in_use']);
      assert.deepStrictEqual(code(await chosen('nas-2', 1)), [409, 'dns_name_in_use']);
      for (const name of ['wpad', 'localhost', '2024']) {
        assert.deepStrictEqual(code(await chosen(name, 1)), [400, 'reserved_dns_name'], name);
      }
      assert.deepStrictEqual(code(await chosen('...', 1)), [400, 'invalid_dns_name']);
      assert.strictEqual((await post('', photos({ name: 'WPAD', port: 9 }))).body.service.dns_label, 'wpad-2');

      // Nor does a device take the name of a service: it would be handed what people type for it.
      await post('', photos({ name: 'Bank', port: 443 }));
      const put = (name) => request(app).put('/api/nodes/node-tv').set(as.admin).send({ name });
      assert.deepStrictEqual(code(await put('bank')), [409, 'name_in_use']);
      assert.deepStrictEqual(code(await put('wpad')), [409, 'name_in_use']);
      const { firstFreeName } = require('../utils/deviceName');
      assert.strictEqual(await firstFreeName(pool, { organizationId: ORG, name: 'Bank', exceptId: '' }), 'Bank 2');
    });

    it('lets one that was given up rest, except for the same program', async () => {
      const id = await make({ name: 'Files', port: 445 });
      await request(app).delete(`/api/services/${id}`).set(as.admin);
      assert.deepStrictEqual(code(await post('', photos({ dns_label: 'files', port: 80 }))), [409, 'dns_name_resting']);
      assert.strictEqual((await post('', photos({ name: 'Files', port: 80 }))).body.service.dns_label, 'files-2');
      const again = await post('', photos({ name: 'Files', port: 445 }));
      assert.strictEqual(again.body.service.dns_label, 'files');
      // It rests as well when the device goes with everything on it, and until the time is over.
      await pool.query(`DELETE FROM nodes WHERE id = 'node-nas'`);
      const onTv = (port) => post('', { ...photos({ dns_label: 'files', port }), node_id: 'node-tv' });
      assert.deepStrictEqual(code(await onTv(80)), [409, 'dns_name_resting']);
      await pool.query(`UPDATE resting_service_names SET until = NOW() - INTERVAL '1 second'`);
      assert.strictEqual((await onTv(80)).status, 201);
    });

    describe('and their ending', () => {
      const end = (search_domain, who = 'admin') =>
        request(app).put(`/api/organizations/${ORG}`).set(as[who]).send({ search_domain });
      const netmap = () => NetmapService.buildNetmap('node-anna-phone');
      const platform = (role) => pool.query('UPDATE users SET role = $1 WHERE id = $2', [role, person('admin').id]);

      it('are as an administrator chooses, and a public domain only as who runs the installation does', async () => {
        await platform('user');
        await make({ access: [person('anna')] });
        const before = (await netmap()).version;
        assert.strictEqual((await end(' Home.Internal. ')).body.organization.search_domain, 'home.internal');
        assert.deepStrictEqual(await namesOf('anna-phone'), [`photos.home.internal ${NAS} TCP 2342`]);
        assert.notStrictEqual((await netmap()).version, before, 'the nodes have to fetch it');
        for (const good of ['internal', 'home.arpa', 'casa.neronet']) {
          assert.strictEqual((await end(good)).status, 200, good);
        }
        for (const theirs of ['www.bank.co.uk', 'casa.example.com']) {
          assert.deepStrictEqual(code(await end(theirs)), [403, 'public_ending'], theirs);
        }
        assert.strictEqual((await end('casa.internal', 'anna')).status, 403);
        await platform('super-admin');
        assert.strictEqual((await end('casa.example.com')).status, 200);
        for (const bad of ['casa.local', 'local', 'a b.internal', '-a.internal', '10.0.0.1', 7, 'x..internal']) {
          assert.deepStrictEqual(code(await end(bad)), [400, 'invalid_ending'], String(bad));
        }
        for (const whole of ['example.com', 'com', 'nas.casa']) {
          assert.deepStrictEqual(code(await end(whole)), [400, 'whole_domain'], whole);
        }
      });

      it('never cover what the devices need from outside', async () => {
        await platform('super-admin');
        const gateway = (endpoint) =>
          request(app).put('/api/devices/gateway').set(as.admin).send({ node_id: 'node-tv', endpoint });
        assert.strictEqual((await gateway('gw.net.example.com:51820')).status, 200);
        for (const ending of ['net.example.com', 'gw.net.example.com']) {
          assert.deepStrictEqual(code(await end(ending)), [400, 'ending_covers_server'], ending);
        }
        assert.strictEqual((await end('casa.example.com')).status, 200);
        assert.deepStrictEqual(code(await gateway('gw.casa.example.com:51820')), [400, 'ending_covers_server']);
      });

      it('go on working under the old one for 30 days, unless it was only just written', async () => {
        await platform('super-admin');
        await pool.query('UPDATE organizations SET search_domain = NULL, search_domain_since = NULL WHERE id = $1', [
          ORG
        ]);
        const endings = async () => (await netmap()).dns.search_domains;
        await end('wrong.example.com');
        assert.deepStrictEqual(await endings(), ['wrong.example.com', 'casa.neronet', 'mesh', 'neronet']);
        await end('casa.example.com');
        assert.deepStrictEqual(await endings(), ['casa.example.com', 'casa.neronet', 'mesh', 'neronet']);
        await pool.query("UPDATE organizations SET search_domain_since = NOW() - INTERVAL '2 days' WHERE id = $1", [
          ORG
        ]);
        // Saved again as it is, it takes nothing away, and a gateway cannot move under the one before.
        await end('casa.example.com');
        assert.deepStrictEqual(await endings(), ['casa.example.com', 'casa.neronet', 'mesh', 'neronet']);
        await end(null);
        const moved = request(app).put('/api/devices/gateway').set(as.admin);
        assert.deepStrictEqual(code(await moved.send({ node_id: 'node-tv', endpoint: 'gw.casa.example.com:51820' })), [
          400,
          'ending_covers_server'
        ]);
        assert.deepStrictEqual(await endings(), ['casa.neronet', 'casa.example.com', 'mesh', 'neronet']);
        await pool.query('UPDATE organizations SET old_search_domain_until = NOW() WHERE id = $1', [ORG]);
        assert.deepStrictEqual(await endings(), ['casa.neronet', 'mesh', 'neronet']);
      });
    });

    it('shows the name of the device while a gateway does not know those of services', async () => {
      await make({ access: [person('anna')] });
      await pool.query(`UPDATE nodes SET profile_gateway_endpoint = 'gw:51820' WHERE id = 'node-tv'`);
      assert.strictEqual((await mine('anna')).services[0].host, 'nas.casa.neronet');
      const { services } = (await request(app).get('/api/services').set(as.admin)).body;
      assert.deepStrictEqual([services[0].host, services[0].outdated], ['photos.casa.neronet', ['tv']]);
      await pool.query(`UPDATE nodes SET node_capabilities = '{service-names-v1}' WHERE id = 'node-tv'`);
      assert.strictEqual((await mine('anna')).services[0].host, 'photos.casa.neronet');
    });
  });
});
