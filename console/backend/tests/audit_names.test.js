// The log names what an entry is about, without the names of hidden devices.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { logAuditEvent, settleAuditWrites } = require('../utils/audit');
const { seedHiddenTier, tokens, NODES, ORG_A, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');

describe('GET /api/audit/events', () => {
  let db;
  let app;
  let auth;
  const read = async (query = {}, actor = 'owner') => {
    const response = await request(app)
      .get('/api/audit/events')
      .query({ limit: 100, ...query })
      .set('Authorization', `Bearer ${auth[actor]}`);
    assert.equal(response.status, 200, response.text);
    return response.body.audit_logs;
  };
  const write = (eventType, targetType, targetId, more = {}) =>
    logAuditEvent({ eventType, organizationId: ORG_A, targetType, targetId, message: 'about something', ...more });

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await seedHiddenTier(db.pool);
    auth = await tokens();
    await settleAuditWrites();
    await db.pool.query('TRUNCATE audit_events, audit_checkpoints');
    await db.pool.query("UPDATE nodes SET name = 'NAS' WHERE id = $1", [NODES.v1.id]);
    await db.pool.query("UPDATE nodes SET name = 'Secret box' WHERE id = $1", [NODES.h1.id]);
    await write('NODE_APPROVE', 'node', NODES.v1.id);
    await write('NODE_APPROVE', 'node', NODES.h1.id);
    await write('COMPARTMENT_UPDATE', 'compartment', HIDDEN_COMPARTMENT);
    await write('AUTH_LOGIN', 'user', 'usr-sec-owner');
    await write('NODE_REVOKE', 'node', 'nod-gone', { message: 'Node Old (blue) phone (nod-gone) revoked — for all' });
    await write('NODE_REVOKE', 'node', 'nod-gone', { message: 'Node Liar (nod-other) revoked' });
    await write('SERVICE_DELETED', 'service', 'svc-gone', { metadata: { before: { name: 'Photos' } } });
    await write('NODE_APPROVE', 'node', NODES.b1.id);
    await write('AUTH_LOGOUT', 'user', 'usr-sec-owner');
    // Hidden and still there: its name is in the sentence and in what was before a renaming.
    await write('NODE_REGISTER', 'node', NODES.h1.id, { message: `Node Secret box (${NODES.h1.id}) created by x` });
    await write('NODE_RENAME', 'node', NODES.h1.id, { metadata: { before: { name: 'Old secret' } } });
    await write('COMPARTMENT_UPDATE', 'compartment', HIDDEN_COMPARTMENT, { metadata: { before: { name: 'Vault' } } });
    // Somebody of another organization, whom the entry does not name.
    await write('USER_UPDATED', 'user', 'usr-sec-owner-b');
    await settleAuditWrites();
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const named = (rows) => rows.map((row) => row.target_name).reverse();

  it('says the name of today, or the one written down when it was deleted', async () => {
    // Without the five about something hidden.
    assert.deepEqual(named(await read()), [
      'NAS',
      'usr-sec-owner',
      'Old (blue) phone',
      null,
      'Photos',
      // Of another organization, whatever the entry says.
      null,
      'usr-sec-owner',
      null
    ]);
    const [entry] = (await read()).slice(-1);
    assert.deepEqual([entry.target_type, entry.target_id], ['node', NODES.v1.id]);
  });

  it('names what is hidden only to who has unlocked it', async () => {
    const [, device, group] = named(await read({}, 'rootOwner'));
    assert.equal(device, 'Secret box');
    assert.ok(group);
  });

  it('leaves out who came and went', async () => {
    const all = await read({ sign_ins: '0' });
    assert.equal(all.length, 6);
    assert.ok(!all.some((row) => row.event_type.startsWith('AUTH_')));
    // As many as asked for, whatever was left out between them.
    assert.equal((await read({ sign_ins: '0', limit: 5 })).length, 5);
    assert.equal((await read({ sign_ins: '0' }, 'superAdmin')).length, 6);
    assert.equal((await read({ sign_ins: '0' }, 'rootOwner')).length, 11);
  });

  it('keeps the entries of another organization away', async () => {
    assert.equal((await read({ sign_ins: '0' }, 'ownerB')).length, 0);
  });

  it('tells who has not unlocked it nothing of what is hidden, also once it is deleted', async () => {
    await db.pool.query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ('nod-dark', 'usr-sec-owner', $1, $2, 'Dark box', 'dark-key', '100.64.77.77', 'fd7a::77:77')`,
      [ORG_A, HIDDEN_COMPARTMENT]
    );
    await db.pool.query(
      `INSERT INTO services (id, organization_id, node_id, name, protocol, port)
       VALUES ('svc-dark', $1, 'nod-dark', 'Dark photos', 'TCP', 80), ('svc-dark-2', $1, 'nod-dark', 'Dark films', 'TCP', 81)`,
      [ORG_A]
    );
    await db.pool.query('TRUNCATE audit_events, audit_checkpoints');
    await write('NODE_REGISTER', 'node', 'nod-dark', {
      message: 'Node Dark box (nod-dark) created by x',
      actorUsername: 'Dark box',
      ipAddress: '203.0.113.9'
    });
    // About something visible, with the hidden device in the sentence or in the details.
    await write('ACL_RULE_CREATE', 'acl_rule', 'rule-1', { message: 'ACL rule rule-1 created: from nod-dark.' });
    await write('ACL_RULE_CREATE', 'acl_rule', 'rule-2', { metadata: { after: { devices: ['nod-dark'] } } });
    await write('SERVICE_MOVED', 'service', 'svc-seen', { metadata: { 'nod-dark': 'Dark box' } });
    await write('SERVICE_DELETED', 'service', 'svc-dark', { metadata: { before: { name: 'Dark photos' } } });
    await write('SERVICE_DELETED', 'service', 'svc-dark-2', { metadata: { before: { name: 'Dark films' } } });
    // An address or a name that somebody only tried says nothing of whether there is one.
    await write('ACL_RULE_CREATE', 'acl_rule', 'rule-3', {
      message: 'ACL rule rule-3 created: 100.64.77.77/32 -> Dark box'
    });
    await write('NODE_APPROVE', 'node', NODES.v1.id, { message: `Device ${NODES.v1.id} approved` });
    await settleAuditWrites();

    const told = async () => (await read()).map((row) => row.target_id).reverse();
    assert.deepEqual(await told(), ['rule-3', NODES.v1.id]);
    const all = (await read({}, 'rootOwner')).reverse();
    assert.equal(all.length, 8);
    assert.match(all[0].message, /Dark box/);
    // One service alone, the other with its device.
    await db.pool.query("DELETE FROM services WHERE id = 'svc-dark'");
    await db.pool.query("DELETE FROM nodes WHERE id = 'nod-dark'");
    const gone = await db.pool.query('SELECT id FROM hidden_gone ORDER BY id');
    assert.deepEqual(
      gone.rows.map((row) => row.id),
      ['nod-dark', 'svc-dark', 'svc-dark-2']
    );
    assert.deepEqual(await told(), ['rule-3', NODES.v1.id]);
  });

  it('finds an id also where it is glued to something else', async () => {
    const id = NODES.h1.id;
    await db.pool.query('TRUNCATE audit_events, audit_checkpoints');
    for (const message of [`silent:${id}`, `${id}->x`, `(${id})`, `${id}: gone.`, `${id}...`, `${id}/32`, `"${id}",`]) {
      await write('NODE_X', 'server', null, { message });
    }
    await write('NODE_X', 'server', null, { message: `${id}2` });
    await settleAuditWrites();
    assert.deepEqual(
      (await read()).map((row) => row.message),
      [`${id}2`]
    );
  });
});
