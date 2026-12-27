// The budget of a person who has signed in: one, whatever addresses the requests come from. Limits are off in the other tests.
delete process.env.SOVEREIGN_RATE_LIMIT_DISABLED;
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');

describe('the budget of a person', () => {
  let db, app, fx;
  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    fx = await createOrgFixture(db.pool);
  });
  after(async () => {
    await db.cleanup();
    await closeValkey();
  });

  it('counts a request once, from every address, and for this person alone', async () => {
    const left = async (address, token) => {
      const res = await request(app)
        .get('/api/nodes')
        .set('X-Forwarded-For', address)
        .set('Authorization', `Bearer ${token}`);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return Number(res.headers['ratelimit-remaining']);
    };
    const first = await left('192.0.2.1', fx.tokens.memberA);
    assert.deepStrictEqual(
      [await left('192.0.2.2', fx.tokens.memberA), await left('192.0.2.3', fx.tokens.memberA)],
      [first - 1, first - 2]
    );
    assert.strictEqual(await left('192.0.2.4', fx.tokens.adminA), first);
  });
});
