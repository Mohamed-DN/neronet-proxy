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
    assert.deepEqual(named(await read()), [
      'NAS',
      null,
      null,
      'usr-sec-owner',
      'Old (blue) phone',
      null,
      'Photos',
      // Of another organization, whatever the entry says.
      null,
      'usr-sec-owner',
      null,
      null,
      null,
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
    assert.equal(all.length, 11);
    assert.ok(!all.some((row) => row.event_type.startsWith('AUTH_')));
    assert.equal((await read({ sign_ins: '0', limit: 7 })).length, 7);
    assert.equal((await read({ sign_ins: '0' }, 'superAdmin')).length, 11);
  });

  it('keeps the entries of another organization away', async () => {
    assert.equal((await read({ sign_ins: '0' }, 'ownerB')).length, 0);
  });
});
