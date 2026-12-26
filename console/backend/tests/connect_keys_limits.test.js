// Keys for other programs (ADR 0084): how often a program may ask. Limits are off in the other tests.
delete process.env.SOVEREIGN_RATE_LIMIT_DISABLED;
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const ConnectKeys = require('../services/ConnectKeys');

describe('limits of keys for other programs', () => {
  let db;
  let app;
  const key = `nnk_${crypto.randomBytes(32).toString('base64url')}`;
  // Each test comes from an address of its own.
  const ask = (address, what = 'devices', { method = 'get', with: shown = key } = {}) =>
    request(app)
      [method](`/api/connect/v1/${what}`)
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', address)
      .set('Authorization', `Bearer ${shown}`);
  const statuses = async (times, one) => {
    const seen = [];
    for (let i = 0; i < times; i++) seen.push((await one()).status);
    return seen;
  };

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await db.pool.query(`INSERT INTO organizations (id, name, slug) VALUES ('org-lim', 'lim', 'lim')`);
    await db.pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-lim', 'lim', 'lim', 'x', 'super-admin', 'org-lim')`
    );
    await db.pool.query(
      `INSERT INTO connect_keys (id, organization_id, name, key_hash, can, created_by, expires_at)
       VALUES ('cnk-${crypto.randomUUID()}', 'org-lim', 'lim', $1, '{devices,wake}', 'usr-lim', NOW() + INTERVAL '1 day')`,
      [crypto.createHash('sha256').update(key).digest('hex')]
    );
  });

  after(async () => {
    await closeValkey();
    await db.cleanup();
  });

  it('wakes six times in ten minutes at most, and still reads', async () => {
    const seen = await statuses(7, () => ask('203.0.113.1', 'wake', { method: 'post' }));
    assert.deepStrictEqual(seen, [404, 404, 404, 404, 404, 404, 429]);
    assert.strictEqual((await ask('203.0.113.1')).status, 200);
  });

  it('counts each key, from whatever address', async () => {
    let n = 0;
    const seen = await statuses(70, () => ask(`203.0.113.${10 + (n++ % 5)}`));
    assert.strictEqual(seen.at(-1), 429);
    assert.ok(seen.filter((s) => s === 200).length <= 60);
  });

  it('counts wrong keys by address before it looks for them', async (t) => {
    const find = t.mock.method(ConnectKeys, 'find');
    const wrong = () => ask('203.0.113.50', 'devices', { with: `nnk_${crypto.randomBytes(32).toString('base64url')}` });
    const seen = await statuses(305, wrong);
    assert.strictEqual(seen.filter((s) => s === 401).length, 300);
    assert.deepStrictEqual(seen.slice(300), [429, 429, 429, 429, 429]);
    assert.strictEqual(find.mock.callCount(), 300, 'the database was asked for a key that came too often');
    assert.strictEqual(
      (await ask('203.0.113.51', 'devices', { with: 'nnk_x' })).status,
      401,
      'another address waits too'
    );
  });
});
