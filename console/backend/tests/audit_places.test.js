// What a session opened with an opening password reads of the log: what an ordinary one does, what is about the hidden groups
// open to its place, and what its person did with the hidden passwords since.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const DuressService = require('../services/DuressService');
const { logAuditEvent, settleAuditWrites } = require('../utils/audit');
const { seedHiddenTier, tokenFor, USERS, NODES, ORG_A, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');

const HERS = USERS.owner.id;
const THEIRS = USERS.admin.id;
const THEIR_GROUP = 'cmp-places-theirs';

describe('the log for two opening passwords of one organization', () => {
  let db;
  let app;
  let auth;

  const get = async (who, path) => {
    const response = await request(app).get(path).set('Authorization', `Bearer ${auth[who]}`);
    assert.equal(response.status, 200, `${path}: ${response.text}`);
    return response;
  };
  const events = async (who) => (await get(who, '/api/audit/events?limit=1000')).body;
  const told = async (who) => (await events(who)).audit_logs.map((entry) => entry.message).reverse();
  const write = (eventType, targetType, targetId, message, more = {}) =>
    logAuditEvent({ eventType, organizationId: ORG_A, targetType, targetId, message, ...more });
  const placeOf = async (id) =>
    (await db.pool.query('SELECT hidden_place FROM users WHERE id = $1', [id])).rows[0].hidden_place;
  const onlyFor = async (group, id) => {
    await db.pool.query('DELETE FROM hidden_openings WHERE compartment_id = $1', [group]);
    await db.pool.query('INSERT INTO hidden_openings (compartment_id, place) VALUES ($1, $2)', [
      group,
      await placeOf(id)
    ]);
  };
  const device = (id, group, vip) =>
    db.pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1::text, $2, $3, $4, 'Box ' || $1::text, 'key-' || $1::text, $5::text, 'fd7a::' || $5::text)`,
      [id, HERS, ORG_A, group, vip]
    );

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await seedHiddenTier(db.pool);
    await db.pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, 'Theirs', 'theirs', '100.64.98.0/24', TRUE)`,
      [THEIR_GROUP, ORG_A]
    );
    await device('nod-theirs', THEIR_GROUP, '100.64.98.9');
    auth = {
      ordinary: await tokenFor(USERS.owner),
      ordinaryAdmin: await tokenFor(USERS.admin),
      hers: await tokenFor(USERS.rootOwner),
      theirs: await tokenFor(USERS.rootAdmin),
      platform: await tokenFor(USERS.superAdmin),
      openedPlatform: await tokenFor({ ...USERS.superAdmin, tier: 'root' })
    };
    await onlyFor(HIDDEN_COMPARTMENT, HERS);
    await onlyFor(THEIR_GROUP, THEIRS);
  });
  beforeEach(async () => {
    await settleAuditWrites();
    await db.pool.query('TRUNCATE audit_events, audit_checkpoints');
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('tells of a hidden group, what is in it and what was deleted from it to who has it open', async () => {
    await device('nod-places-gone', HIDDEN_COMPARTMENT, '100.64.77.21');
    await db.pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, protocol, port)
       VALUES ('svc-places', $1, $2, 'Photos', 'TCP', 80), ('svc-places-gone', $1, 'nod-places-gone', 'Films', 'TCP', 81)`,
      [ORG_A, NODES.h1.id]
    );
    await write('NODE_APPROVE', 'node', NODES.v1.id, 'seen by all');
    await write('COMPARTMENT_UPDATE', 'compartment', HIDDEN_COMPARTMENT, 'group');
    await write('NODE_APPROVE', 'node', NODES.h1.id, 'device');
    await write('SERVICE_UPDATED', 'service', 'svc-places', 'service');
    await write('ACL_RULE_CREATE', 'acl_rule', 'rule-1', 'rule', { metadata: { after: { to: NODES.h1.id } } });
    await write('NODE_APPROVE', 'node', 'nod-places-gone', 'device now gone');
    await write('SERVICE_UPDATED', 'service', 'svc-places-gone', 'service now gone');
    await write('NODE_APPROVE', 'node', 'nod-theirs', 'device of theirs');
    await settleAuditWrites();
    const all = ['seen by all', 'group', 'device', 'service', 'rule', 'device now gone', 'service now gone'];
    const check = async () => {
      assert.deepEqual(await told('hers'), all);
      assert.deepEqual(await told('theirs'), ['seen by all', 'device of theirs']);
      assert.deepEqual(await told('ordinary'), ['seen by all']);
      // Whoever has another group open is told as much of this one as an ordinary session is.
      const { audit_logs: logs } = await events('theirs');
      const { audit_logs: plain } = await events('ordinaryAdmin');
      assert.deepEqual(
        logs.filter((entry) => entry.message !== 'device of theirs'),
        plain
      );
    };
    await check();
    await db.pool.query("DELETE FROM nodes WHERE id = 'nod-places-gone'");
    await check();
    const { audit_logs: logs } = await events('hers');
    assert.equal(logs.find((entry) => entry.message === 'device').target_name, NODES.h1.id);
  });

  it('answers a place that opens nothing exactly like an ordinary session', async () => {
    await write('NODE_APPROVE', 'node', NODES.v1.id, 'seen by all');
    await write('NODE_APPROVE', 'node', NODES.h1.id, 'device');
    await write('NODE_APPROVE', 'node', 'nod-theirs', 'device of theirs');
    await settleAuditWrites();
    const place = await placeOf(THEIRS);
    await db.pool.query('DELETE FROM hidden_openings WHERE place = $1', [place]);
    try {
      assert.deepEqual(await events('theirs'), await events('ordinaryAdmin'));
      assert.equal((await events('theirs')).total, 1);
    } finally {
      await onlyFor(THEIR_GROUP, THEIRS);
    }
  });

  it('leaves out an entry that names something hidden from the reader beside something open to them', async () => {
    await write('ACL_RULE_CREATE', 'acl_rule', 'rule-2', `from ${NODES.h1.id} to nod-theirs`);
    await write('NODE_APPROVE', 'node', NODES.h1.id, 'moved', { metadata: { before: { group: THEIR_GROUP } } });
    await settleAuditWrites();
    assert.deepEqual(await told('hers'), []);
    assert.deepEqual(await told('theirs'), []);
  });

  it('tells nobody of what was deleted before its group was written down', async () => {
    await db.pool.query("INSERT INTO hidden_gone (id) VALUES ('nod-places-old')");
    await write('NODE_APPROVE', 'node', 'nod-places-old', 'long gone');
    await settleAuditWrites();
    for (const who of ['hers', 'theirs', 'ordinary', 'openedPlatform']) assert.deepEqual(await told(who), [], who);
  });

  it('tells of the hidden passwords only their own person, and only since the place there is now', async () => {
    const byHer = { actorUserId: HERS, actorUsername: HERS };
    await db.pool.query("UPDATE users SET hidden_place_since = NOW() - INTERVAL '1 hour' WHERE id = ANY($1)", [
      [HERS, THEIRS]
    ]);
    await write('VAULT_UNLOCKED', null, null, 'before', byHer);
    await settleAuditWrites();
    await db.pool.query("UPDATE audit_events SET created_at = NOW() - INTERVAL '2 hours'");
    await write('VAULT_UNLOCKED', null, null, 'opened', byHer);
    await write('AUTH_STEGANO_UPDATE', 'user', HERS, 'changed');
    await write('DURESS_STEALTH_WIPE_REFUSED', 'organization', ORG_A, 'refused', byHer);
    await write('VAULT_GIVEN', 'compartment', HIDDEN_COMPARTMENT, 'her group', byHer);
    // Also of what they did themselves: nothing of a group that is not open to them.
    await write('VAULT_GIVEN', 'compartment', THEIR_GROUP, 'group of theirs', byHer);
    await write('VAULT_GIVEN', 'compartment', HIDDEN_COMPARTMENT, 'by somebody else');
    await write('VAULT_UNLOCKED', null, null, 'opened by them', { actorUserId: THEIRS });
    await settleAuditWrites();
    assert.deepEqual(await told('hers'), ['opened', 'changed', 'refused', 'her group']);
    assert.deepEqual(await told('theirs'), ['opened by them']);
    assert.deepEqual(await told('ordinary'), []);
    assert.deepEqual(await told('ordinaryAdmin'), []);
    assert.deepEqual(await told('openedPlatform'), []);
  });

  it('gives no session the numbers of the chain, the fingerprints or a count', async () => {
    await write('NODE_APPROVE', 'node', NODES.v1.id, 'seen by all');
    await write('NODE_APPROVE', 'node', NODES.h1.id, 'device');
    await settleAuditWrites();
    await request(app)
      .post('/api/audit/checkpoints')
      .set('Authorization', `Bearer ${auth.openedPlatform}`)
      .expect(201)
      .expect(({ body }) =>
        assert.deepEqual(Object.keys(body.checkpoint).sort(), ['created_at', 'id', 'public_key', 'signature'])
      );
    await db.pool.query(
      `INSERT INTO recovery_proofs (proof_type, status, verified_at, source_database, target_database, tables_verified,
                                    audit_chain_status, total_records_verified, execution_duration_ms, integrity_hash)
       VALUES ('EPHEMERAL_RESTORE_VERIFICATION', 'VERIFIED_PASS', NOW(), 'a', 'b', '{"nodes": 5}', '{}', 5, 1, 'x')`
    );
    // With its hidden groups closed, the opened session is to read what the ordinary one does.
    await db.pool.query('DELETE FROM hidden_openings WHERE place = $1', [await placeOf(USERS.superAdmin.id)]);
    const keysOf = (value) =>
      value && typeof value === 'object'
        ? Object.entries(value).flatMap(([key, below]) => [Array.isArray(value) ? '' : key, ...keysOf(below)])
        : [];
    for (const path of [
      '/api/audit/events',
      '/api/audit/export',
      '/api/audit/export?format=csv',
      '/api/audit/verify',
      '/api/audit/verify?from=100000',
      '/api/audit/checkpoints',
      '/api/audit/recovery-proof/latest',
      '/api/privacy'
    ]) {
      const opened = await get('openedPlatform', path);
      const plain = await get('platform', path);
      const { export_timestamp: at, ...rest } = opened.body;
      const { export_timestamp: plainAt, ...plainRest } = plain.body;
      assert.equal(typeof at, typeof plainAt);
      assert.deepEqual(rest, plainRest, path);
      if (path.includes('csv')) assert.equal(opened.text, plain.text);
      assert.doesNotMatch(opened.text, /sequence|entry_hash|prev_hash|checkpoint_hash|last_event_id/, path);
      const counted = keysOf(opened.body).filter((key) => /_count|events_|_events|records|tables/.test(key));
      assert.deepEqual(counted, [], path);
    }
    const { body } = await get('openedPlatform', '/api/audit/export');
    assert.equal(body.complete, false);
    assert.equal(body.total_exported, 1);
    assert.deepEqual((await get('openedPlatform', '/api/audit/verify')).body.verification, {
      valid: true,
      integrity_profile: 'canonical-v3'
    });
  });

  it('starts with nothing of what was before when somebody chooses another opening password', async () => {
    await write('NODE_APPROVE', 'node', NODES.v1.id, 'seen by all');
    await write('NODE_APPROVE', 'node', 'nod-theirs', 'device of theirs');
    await write('VAULT_UNLOCKED', null, null, 'opened by them', { actorUserId: THEIRS });
    await settleAuditWrites();
    assert.deepEqual(await told('theirs'), ['seen by all', 'device of theirs', 'opened by them']);
    await db.pool.query("UPDATE users SET password_hash_root = 'another' WHERE id = $1", [THEIRS]);
    // The same session goes on with the place its person has now.
    assert.deepEqual(await told('theirs'), ['seen by all']);
  });

  it('says of an erasure that it was, without how much there was, and keeps what the person had open', async () => {
    await write('NODE_APPROVE', 'node', NODES.h1.id, 'device');
    await write('NODE_APPROVE', 'node', 'nod-theirs', 'device of theirs');
    await write('COMPARTMENT_UPDATE', 'compartment', HIDDEN_COMPARTMENT, 'group');
    const { rows } = await db.pool.query('SELECT * FROM users WHERE id = $1', [HERS]);
    const { compartments } = await DuressService.wipeHiddenCompartments(rows[0]);
    assert.equal(compartments, 2);
    await settleAuditWrites();
    const messages = await told('hers');
    assert.ok(messages.includes('device') && messages.includes('group'));
    assert.ok(!messages.includes('device of theirs'));
    const erased = (await events('hers')).audit_logs.filter((entry) => entry.event_type.startsWith('DURESS_'));
    assert.equal(erased.length, 1);
    assert.doesNotMatch(erased[0].message, /\d/);
    for (const who of ['theirs', 'ordinary']) {
      const { audit_logs: logs } = await events(who);
      assert.ok(!logs.some((entry) => /^DURESS_/.test(entry.event_type) || /hidden/i.test(entry.message)), who);
    }
  });
});
