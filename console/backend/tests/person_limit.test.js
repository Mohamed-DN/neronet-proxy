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
    const left = async (address, token, path = '/api/nodes', status = 200) => {
      const res = await request(app).get(path).set('X-Forwarded-For', address).set('Authorization', `Bearer ${token}`);
      assert.strictEqual(res.status, status, JSON.stringify(res.body));
      return Number(res.headers['ratelimit-remaining']);
    };
    const first = await left('192.0.2.1', fx.tokens.memberA);
    assert.deepStrictEqual(
      [await left('192.0.2.2', fx.tokens.memberA), await left('192.0.2.3', fx.tokens.memberA)],
      [first - 1, first - 2]
    );
    // Two routers read the sign-in of this one.
    assert.strictEqual(await left('192.0.2.5', fx.tokens.memberA, '/api/nodes/none/nothing', 404), first - 3);
    assert.strictEqual(await left('192.0.2.4', fx.tokens.adminA), first);
  });
});
