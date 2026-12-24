// A page at another name of the console's own domain is the same site to a browser, so it is kept out by its origin.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const cookies = require('../utils/cookies');
const { createApp } = require('../server');

describe('a page at a neighbouring name', () => {
  let db;
  let app;
  let token;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await db.pool.query(
      `INSERT INTO users (id, username, email, password_hash, role) VALUES ('u-1', 'anna', 'anna', 'x', 'super-admin')`
    );
    token = await issueConsoleTestToken({ sub: 'u-1', id: 'u-1', username: 'anna', role: 'super-admin' });
  });
  after(() => db.cleanup());

  it('changes nothing with the cookies of whoever visits it', async () => {
    const form = (headers) =>
      request(app)
        .post('/api/organizations')
        .set({ Cookie: `token=${token}`, ...headers })
        .type('form')
        .send({ name: 'Planted' });
    for (const headers of [
      { 'Sec-Fetch-Site': 'same-site', Origin: 'https://photos.casa.example.com' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { Origin: 'https://photos.casa.example.com' },
      { Origin: 'null' }
    ]) {
      const res = await form(headers);
      assert.deepStrictEqual([res.status, res.body.code], [403, 'foreign_origin'], JSON.stringify(headers));
    }
    const { rows } = await db.pool.query(`SELECT 1 FROM organizations WHERE name = 'Planted'`);
    assert.strictEqual(rows.length, 0);
    // The console itself, and a program that is no browser.
    assert.strictEqual((await form({ 'Sec-Fetch-Site': 'same-origin' })).status, 201);
    assert.strictEqual((await form({}).send({ slug: 'second' })).status, 201);
  });

  it('cannot plant a sign-in', () => {
    const headers = { 'x-forwarded-proto': 'https' };
    const planted = cookies.parseCookies({ headers: { ...headers, cookie: 'token=theirs; refreshToken=theirs' } });
    assert.deepStrictEqual([planted.token, planted.refreshToken], [undefined, undefined]);
    const both = cookies.parseCookies({
      headers: { ...headers, cookie: 'token=theirs; __Host-token=ours; token=theirs' }
    });
    assert.strictEqual(both.token, 'ours');

    const written = [];
    const res = { cookie: (name, _value, options) => written.push([name, options]) };
    cookies.setAuthCookies({ headers }, res, { token: 'a', refreshToken: 'b' });
    cookies.setOidcCookie({ headers }, res, 'c', 1000);
    assert.deepStrictEqual(
      written.map(([name]) => name),
      ['__Host-token', '__Host-refreshToken', '__Host-neronet_oidc']
    );
    for (const [, options] of written) {
      assert.deepStrictEqual([options.secure, options.path, options.domain], [true, '/', undefined]);
    }
  });
});
