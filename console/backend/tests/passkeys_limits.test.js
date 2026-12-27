// Signing in with a passkey (ADR 0099): how often one may ask. Limits are off in the other tests.
delete process.env.SOVEREIGN_RATE_LIMIT_DISABLED;
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');

describe('limits of passkeys', () => {
  let db;
  let app;
  const from = (address, call) =>
    call
      .set('Origin', 'http://localhost:8081')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', address)
      .send({});

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
  });
  after(async () => {
    await closeValkey();
    await db.cleanup();
  });

  it('counts the three requests of the sign-in page together, by address', async () => {
    const ask = (address, path) => from(address, request(app).post(`/api/auth/passkeys/${path}`));
    for (let i = 0; i < 100; i++) {
      assert.equal((await ask('203.0.113.1', 'sign-in/start')).status, 200);
      assert.equal((await ask('203.0.113.1', 'sign-in')).status, 400);
    }
    assert.equal((await ask('203.0.113.1', 'sign-in/start')).status, 429);
    assert.equal((await ask('203.0.113.1', 'sign-in')).status, 429);
    assert.equal(
      (await request(app).get('/api/auth/passkeys/offer').set('X-Forwarded-For', '203.0.113.1')).status,
      429
    );
    assert.equal((await ask('203.0.113.2', 'sign-in/start')).status, 200);
  });

  it('counts the tries to add one for the person, from whatever address and session', async () => {
    const id = `usr-${crypto.randomUUID()}`;
    await db.pool.query(
      "INSERT INTO users (id, username, email, password_hash, role) VALUES ($1::text, $1::text, $1::text || '@test.local', 'x', 'user')",
      [id]
    );
    // One session alone is stopped after five, by the limit of the own password.
    const session = () => issueConsoleTestToken({ id, username: id, role: 'user' });
    const tokens = [await session(), await session()];
    const seen = [];
    for (let i = 0; i < 9; i++) {
      const call = request(app)
        .post('/api/passkeys/start')
        .set('Authorization', `Bearer ${tokens[i % 2]}`);
      seen.push((await from(`203.0.113.${10 + i}`, call)).status);
    }
    assert.deepEqual(seen, [400, 400, 400, 400, 400, 400, 400, 400, 429]);
  });
});
