// File spaces on request (ADR 0071): who gets one, what a file server is told, and what its answers can change.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const FileSpaces = require('../services/FileSpaces');
const ServiceAccess = require('../services/ServiceAccess');
const { deleteAccount, deleteOrganization } = require('../services/AccountRemoval');

const ORG = 'org-spc';
const OTHER = 'org-spc-other';
const OWN = 'my own password';
const PASSWORD = 'abcd-efgh-jkmn-pqrs-tuvw';
const id = (name) => `usr-spc-${name}`;

describe('file spaces', () => {
  let db;
  let pool;
  let app;
  let provider;
  let token;
  const as = {};

  const call = (who, method, path, body) => {
    const r = request(app)
      [method](`/api/spaces${path}`)
      .set(who === 'server' ? { Authorization: `Bearer ${token}` } : as[who]);
    return body === undefined ? r : r.send(body);
  };
  const ask = (who, name, size = 10, more = {}) =>
    call(who, 'post', '/', { provider_id: provider, name, size_gib: size, ...more });
  const orders = async () => (await call('server', 'get', '/provider/orders').expect(200)).body.orders;
  const answer = (order, body) => call('server', 'post', `/provider/orders/${order.id}`, body);
  const space = async (name) =>
    (await pool.query('SELECT * FROM spaces WHERE name = $1 ORDER BY created_at DESC', [name])).rows[0];
  const made = async (who, name, number) => {
    await ask(who, name).expect(201);
    const [order] = (await orders()).filter((o) => o.name === name);
    await answer(order, { done: true, number }).expect(204);
    return (await space(name)).id;
  };
  const allow = (who, right = {}) =>
    call('admin', 'put', `/providers/${provider}/people/${id(who)}`, right).expect(204);

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    const hash = await bcrypt.hash(OWN, 4);
    for (const org of [ORG, OTHER]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [org]);
    }
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['auditor', ORG, 'auditor'],
      ['anna', ORG, 'member'],
      ['bruno', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $3, 'user', $4)`,
        [id(name), `spc-${name}`, hash, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id(name)}`,
        id(name),
        org,
        role
      ]);
      const session = { sub: id(name), id: id(name), username: `spc-${name}`, role: 'user', organization_id: org };
      as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(session)}` };
    }
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM space_providers');
    await pool.query('DELETE FROM services');
    const { body } = await call('admin', 'post', '/providers', {
      name: 'Casa',
      host: 'fs.example.org',
      max_gib: 100,
      current_password: OWN
    }).expect(201);
    ({ id: provider, token } = body);
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
    closeValkey();
  });

  it('nobody but administrators can ask until somebody is chosen', async () => {
    assert.deepStrictEqual((await call('anna', 'get', '/mine').expect(200)).body, { providers: [], spaces: [] });
    await ask('anna', 'anna').expect(404);
    await ask('auditor', 'auditor').expect(404);
    await ask('stranger', 'stranger').expect(404);
    await request(app).post('/api/spaces').send({}).expect(401);
    await allow('anna');
    assert.strictEqual((await ask('anna', 'anna').expect(201)).body.status, 'waiting');
    await ask('bruno', 'bruno').expect(404);
    await call('admin', 'patch', `/providers/${provider}`, {
      everyone_may_ask: true,
      current_password: OWN
    }).expect(204);
    await ask('bruno', 'bruno').expect(201);
    await ask('stranger', 'stranger').expect(404);
    assert.deepStrictEqual(await orders(), []);
  });

  it('an administrator gets it at once, others within what they were given', async () => {
    assert.strictEqual((await ask('admin', 'mohamed', 100).expect(201)).body.status, 'making');
    await allow('anna', { free_spaces: 2, free_gib: 30 });
    assert.strictEqual((await ask('anna', 'anna', 20).expect(201)).body.status, 'making');
    assert.strictEqual((await ask('anna', 'anna-2', 20).expect(201)).body.status, 'waiting', 'too much together');
    assert.strictEqual((await ask('anna', 'anna-3', 10).expect(201)).body.status, 'making');
    assert.strictEqual((await ask('anna', 'anna-4', 1).expect(201)).body.status, 'waiting', 'too many');
    // Two at the same moment share what is left.
    await allow('bruno', { free_spaces: 1, free_gib: 10 });
    const two = await Promise.all([ask('bruno', 'bruno-a'), ask('bruno', 'bruno-b')]);
    assert.deepStrictEqual(two.map((r) => r.body.status).sort(), ['making', 'waiting']);
  });

  it('a yes comes from an administrator, and only once', async () => {
    await allow('anna');
    const { id: wanted } = (await ask('anna', 'anna', 50, { reason: 'photos' }).expect(201)).body;
    for (const who of ['anna', 'bruno', 'auditor']) {
      await call(who, 'post', `/${wanted}/decision`, { approve: true }).expect(403);
    }
    await call('stranger', 'post', `/${wanted}/decision`, { approve: true }).expect(404);
    const [listed] = (await call('auditor', 'get', '/').expect(200)).body.providers;
    assert.strictEqual(listed.spaces[0].reason, 'photos');
    assert.ok(!JSON.stringify(listed).includes('token_hash'));
    await call('anna', 'get', '/').expect(403);
    await call('admin', 'post', `/${wanted}/decision`, { approve: true, size_gib: 101 }).expect(400);
    await call('admin', 'post', `/${wanted}/decision`, { approve: true, size_gib: 20 }).expect(204);
    await call('admin', 'post', `/${wanted}/decision`, { approve: false }).expect(409);
    await call('anna', 'delete', `/${wanted}/request`).expect(409);
    const [order] = await orders();
    assert.deepStrictEqual(order, { id: order.id, kind: 'make', name: 'anna', size_gib: 20 });
  });

  it('names are unique, also those of closed spaces, and free again after a no', async () => {
    await allow('anna');
    const { id: wanted } = (await ask('anna', 'photos').expect(201)).body;
    await ask('admin', 'photos').expect(409);
    await call('admin', 'post', `/${wanted}/decision`, { approve: false }).expect(204);
    const own = await made('admin', 'photos', 1900000000);
    await call('admin', 'post', `/${own}/close`).expect(204);
    const [close] = await orders();
    assert.deepStrictEqual([close.kind, close.number], ['close', 1900000000]);
    await answer(close, { done: true }).expect(204);
    await ask('admin', 'photos').expect(409);
    for (const name of ['', 'a', 'Anna', '../x', 'a b', 'anna-', '-anna', '1anna', 'anna-deleted', 'a'.repeat(21), 7]) {
      await ask('admin', name).expect(400);
    }
    // What the file server would refuse only after somebody said yes.
    for (const name of ['admin', 'root', 'www-data']) {
      assert.strictEqual((await ask('admin', name).expect(400)).body.code, 'invalid_name');
    }
    for (const size of [0, 1.5, '5', 101, null]) await ask('admin', 'other', size).expect(400);
  });

  it('one person cannot flood the administrators', async () => {
    await allow('anna');
    for (const n of [1, 2, 3]) await ask('anna', `anna-${n}`).expect(201);
    await ask('anna', 'anna-4').expect(429);
    for (let n = 4; n <= 10; n++) {
      const last = await space(`anna-${n - 1}`);
      await call('bruno', 'delete', `/${last.id}/request`).expect(404);
      await call('anna', 'delete', `/${last.id}/request`).expect(204);
      await ask('anna', `anna-${n}`).expect(201);
    }
    await call('anna', 'delete', `/${(await space('anna-10')).id}/request`).expect(204);
    await ask('anna', 'anna-11').expect(429);
  });

  it('a token opens the orders of its own file server and nothing else', async () => {
    const other = (
      await call('admin', 'post', '/providers', { name: 'Two', host: 'two', max_gib: 5, current_password: OWN }).expect(
        201
      )
    ).body;
    await ask('admin', 'mohamed').expect(201);
    const [order] = await orders();
    const mine = token;
    token = other.token;
    assert.deepStrictEqual(await orders(), []);
    await answer(order, { done: true, number: 1900000000 }).expect(404);
    for (const path of ['/', '/mine']) await call('server', 'get', path).expect(401);
    token = mine;
    const { body } = await call('admin', 'post', `/providers/${provider}/token`, { current_password: OWN }).expect(200);
    await call('server', 'get', '/provider/orders').expect(401);
    token = body.token;
    assert.strictEqual((await orders()).length, 1);
    await call('admin', 'post', `/providers/${provider}/token`, { current_password: 'wrong' }).expect(400);
    await call('admin', 'get', '/provider/orders').expect(401);
    const { rows } = await pool.query('SELECT * FROM space_providers');
    assert.ok(!JSON.stringify(rows).includes(token));
  });

  it('the first password is shown to its person once, and stored nowhere', async () => {
    await allow('anna', { free_spaces: 1, free_gib: 10 });
    const own = await made('anna', 'anna', 1900000001);
    await call('admin', 'post', `/${own}/password`, { current_password: OWN }).expect(404);
    await call('anna', 'post', `/${own}/password`, { current_password: 'wrong' }).expect(400);
    assert.deepStrictEqual(await orders(), []);
    const shown = call('anna', 'post', `/${own}/password`, { current_password: OWN }).then((r) => r);
    let order;
    for (let i = 0; i < 100 && !order; i++) {
      [order] = await orders();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepStrictEqual([order.kind, order.number], ['first_password', 1900000001]);
    await answer(order, { done: true, password: '<b>http://evil</b>' }).expect(400);
    await answer(order, { done: true, password: PASSWORD }).expect(204);
    const reply = await shown;
    assert.deepStrictEqual([reply.status, reply.body], [200, { name: 'anna', password: PASSWORD }]);
    assert.strictEqual(reply.headers['cache-control'], 'no-store');
    await call('anna', 'post', `/${own}/password`, { current_password: OWN }).expect(409);
    await settleAuditWrites();
    for (const table of ['spaces', 'space_orders', 'audit_events']) {
      const { rows } = await pool.query(`SELECT * FROM ${table}`);
      assert.ok(!JSON.stringify(rows).includes(PASSWORD), table);
    }
  });

  it('a password that did not come can be asked for again, one that was used cannot', async () => {
    const own = await made('admin', 'mohamed', 1900000001);
    for (const [refusal, again] of [
      ['busy', 'ready'],
      ['used', 'given']
    ]) {
      const shown = call('admin', 'post', `/${own}/password`, { current_password: OWN }).then((r) => r);
      let order;
      for (let i = 0; i < 100 && !order; i++) {
        [order] = await orders();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await answer(order, { done: false, refusal }).expect(204);
      const reply = await shown;
      assert.deepStrictEqual([reply.status, reply.body.code], [409, `password_${refusal}`]);
      assert.strictEqual((await call('admin', 'get', '/mine')).body.spaces[0].password, again);
    }
  });

  it('somebody without a password asks for a new one, and an administrator says when it is there', async () => {
    await allow('anna');
    await allow('bruno');
    const own = (await ask('anna', 'anna').expect(201)).body.id;
    await call('anna', 'post', `/${own}/new-password`).expect(409);
    await call('admin', 'post', `/${own}/decision`, { approve: true }).expect(204);
    await answer((await orders())[0], { done: true, number: 1900000001 }).expect(204);
    const early = await call('anna', 'post', `/${own}/new-password`).expect(409);
    assert.strictEqual(early.body.code, 'password_ready', 'the first one is still to be had');
    await pool.query('UPDATE spaces SET password_at = NOW()');
    for (const who of ['bruno', 'auditor', 'stranger', 'admin']) {
      await call(who, 'post', `/${own}/new-password`).expect(404);
    }
    const waits = async (who) => {
      const { body } = await call(who, 'get', who === 'admin' ? '/' : '/mine').expect(200);
      return Boolean((body.providers[0]?.spaces ?? body.spaces)[0].password_asked_at);
    };
    await call('anna', 'post', `/${own}/new-password`).expect(204);
    await call('anna', 'post', `/${own}/new-password`).expect(204);
    assert.deepStrictEqual([await waits('anna'), await waits('admin')], [true, true]);
    assert.deepStrictEqual(await orders(), [], 'the file server is not asked: its owner makes it there');
    for (const who of ['bruno', 'auditor', 'stranger']) {
      await call(who, 'delete', `/${own}/new-password`).expect(404);
    }
    await call('admin', 'delete', `/${own}/new-password`).expect(204);
    assert.deepStrictEqual([await waits('anna'), await waits('admin')], [false, false]);
    await call('anna', 'post', `/${own}/new-password`).expect(204);
    await call('anna', 'post', `/${own}/close`).expect(204);
    assert.strictEqual((await space('anna')).password_asked_at, null);
    await call('anna', 'post', `/${own}/new-password`).expect(409);
  });

  it('what came to nothing can be put away by its person, or by an administrator', async () => {
    await allow('anna');
    await allow('bruno');
    const denied = (await ask('anna', 'anna').expect(201)).body.id;
    await call('admin', 'delete', `/${denied}/request`).expect(404);
    await call('admin', 'post', `/${denied}/decision`, { approve: false }).expect(204);
    await call('bruno', 'delete', `/${denied}/request`).expect(404);
    await call('anna', 'delete', `/${denied}/request`).expect(204);
    assert.deepStrictEqual((await call('anna', 'get', '/mine').expect(200)).body.spaces, []);
    const failed = (await ask('anna', 'anna').expect(201)).body.id;
    await call('admin', 'post', `/${failed}/decision`, { approve: true }).expect(204);
    await call('anna', 'delete', `/${failed}/request`).expect(409);
    await answer((await orders())[0], { done: false, refusal: 'total_reached' }).expect(204);
    await call('admin', 'delete', `/${failed}/request`).expect(204);
    assert.deepStrictEqual((await call('admin', 'get', '/').expect(200)).body.providers[0].spaces, []);
  });

  it('what an answer says changes its own order only, once, and is never an address', async () => {
    await ask('admin', 'mohamed').expect(201);
    const [order] = await orders();
    await answer(order, { done: true }).expect(400);
    await answer(order, { done: false, refusal: 'Go to http://evil' }).expect(400);
    await answer(order, { done: true, number: 1900000000, host: 'evil.example' }).expect(204);
    await answer(order, { done: false, refusal: 'failed' }).expect(204);
    const [shown] = (await call('admin', 'get', '/mine')).body.spaces;
    assert.deepStrictEqual([shown.status, shown.host], ['open', 'fs.example.org']);
    // The number of one space is not given to another.
    await ask('admin', 'second').expect(201);
    const [next] = await orders();
    await answer(next, { done: true, number: 1900000000 }).expect(409);
    await answer(next, { done: false, refusal: 'bad_name' }).expect(204);
    assert.strictEqual((await space('second')).failure, 'bad_name');
    await ask('admin', 'second').expect(201);
  });

  it('the report of the file server tells how full its spaces are, and what its owner did there', async () => {
    const own = await made('admin', 'mohamed', 1900000001);
    const report = (more) =>
      call('server', 'put', '/provider/spaces', {
        spaces: [{ number: 1900000001, name: 'mohamed', open: true, used_bytes: 5, size_gib: 10, ...more }]
      });
    await report().expect(204);
    assert.strictEqual((await call('admin', 'get', '/mine')).body.spaces[0].used_bytes, 5);
    await report({ name: 'another', used_bytes: 7 }).expect(204);
    assert.strictEqual(Number((await space('mohamed')).used_bytes), 5);
    await report({ open: false }).expect(204);
    assert.strictEqual((await space('mohamed')).status, 'closed');
    await report({ open: true, size_gib: 40 }).expect(204);
    assert.deepStrictEqual([(await space('mohamed')).status, (await space('mohamed')).size_gib], ['open', 40]);
    await report({ used_bytes: -1 }).expect(400);
    // A new limit counts when it is done.
    await call('admin', 'put', `/${own}/size`, { size_gib: 60 }).expect(204);
    await call('admin', 'put', `/${own}/size`, { size_gib: 70 }).expect(204);
    const [limit, ...rest] = await orders();
    assert.deepStrictEqual([limit.kind, limit.size_gib, rest.length], ['limit', 70, 0]);
    assert.strictEqual((await space('mohamed')).size_gib, 40);
    const resizing = async () => (await call('admin', 'get', '/')).body.providers[0].spaces[0].resizing;
    assert.strictEqual(await resizing(), true);
    await answer(limit, { done: true }).expect(204);
    assert.strictEqual((await space('mohamed')).size_gib, 70);
    assert.strictEqual(await resizing(), undefined);
  });

  it('a password is fetched before the orders in front of it', async () => {
    const own = await made('admin', 'mohamed', 1900000001);
    await call('admin', 'put', `/${own}/size`, { size_gib: 60 }).expect(204);
    const shown = call('admin', 'post', `/${own}/password`, { current_password: OWN }).then((r) => r);
    let first = [];
    for (let i = 0; i < 100 && first.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      first = await orders();
    }
    assert.deepStrictEqual(
      first.map((o) => o.kind),
      ['first_password', 'limit']
    );
    await answer(first[0], { done: true, password: PASSWORD }).expect(204);
    assert.strictEqual((await shown).body.password, PASSWORD);
  });

  it('a space that the file server does not list any more is said, and only an administrator puts it away', async () => {
    await allow('anna', { free_spaces: 1, free_gib: 10 });
    const own = await made('anna', 'anna', 1900000001);
    const report = (...spaces) => call('server', 'put', '/provider/spaces', { spaces }).expect(204);
    const there = { number: 1900000001, name: 'anna', open: false, used_bytes: 5, size_gib: 10 };
    const shown = async (who) => {
      const { body } = await call(who, 'get', who === 'anna' ? '/mine' : '/').expect(200);
      return (body.providers[0].spaces ?? body.spaces)[0];
    };
    await report(there);
    await call('admin', 'delete', `/${own}/request`).expect(404);
    assert.strictEqual((await shown('anna')).missing, undefined);
    // Another space of the same name is not this one.
    await report({ ...there, number: 1900000002 });
    const since = (await space('anna')).missing_at;
    await report();
    assert.deepStrictEqual((await space('anna')).missing_at, since);
    assert.deepStrictEqual([(await shown('anna')).status, (await shown('anna')).missing], ['closed', true]);
    assert.strictEqual((await shown('admin')).missing, true);
    await report(there);
    assert.strictEqual((await shown('admin')).missing, undefined);
    await report();
    await call('anna', 'delete', `/${own}/request`).expect(409);
    await call('admin', 'delete', `/${own}/request`).expect(204);
    // Its name and its size are free again.
    assert.strictEqual((await ask('anna', 'anna').expect(201)).body.status, 'making');
  });

  it('a space that is open there and unknown here is said, with its number', async () => {
    const known = await made('admin', 'mohamed', 1900000001);
    const line = (number, name, open = true) => ({ number, name, open, used_bytes: 0 });
    const report = (...spaces) => call('server', 'put', '/provider/spaces', { spaces }).expect(204);
    const unknown = async () => (await call('admin', 'get', '/').expect(200)).body.providers[0].unknown;
    await report(line(1900000001, 'mohamed'), line(1900000003, 'old', false));
    assert.strictEqual(await unknown(), undefined);
    // Its answer is on the way.
    await ask('admin', 'photos').expect(201);
    await report(line(1900000001, 'mohamed'), line(1900000004, 'photos'));
    assert.strictEqual(await unknown(), undefined);
    // As after a restore: one was made since, and one has the name of another.
    await report(line(1900000002, 'mohamed'), line(1900000005, 'bruno'));
    assert.deepStrictEqual(await unknown(), [
      { name: 'bruno', number: 1900000005 },
      { name: 'mohamed', number: 1900000002 }
    ]);
    assert.strictEqual((await call('admin', 'get', '/mine')).body.providers[0].unknown, undefined);
    assert.strictEqual((await space('mohamed')).id, known);
    // Closed there, it is no news any more.
    await report(line(1900000001, 'mohamed'), line(1900000005, 'bruno', false));
    assert.strictEqual(await unknown(), undefined);
  });

  it('a closing that the file server will never do is not ordered for ever, and an administrator is told', async () => {
    for (const refusal of ['not_ours', 'no_such_space']) {
      await allow('anna', { free_spaces: 9, free_gib: 90 });
      const name = refusal.replaceAll('_', '-');
      const own = await made('anna', name, refusal === 'not_ours' ? 1900000001 : 1900000002);
      await call('anna', 'post', `/${own}/close`).expect(204);
      await answer((await orders())[0], { done: false, refusal }).expect(204);
      await pool.query("UPDATE space_orders SET created_at = created_at - INTERVAL '11 minutes'");
      await FileSpaces.lookAfter();
      assert.deepStrictEqual(await orders(), []);
      const [mine] = (await call('anna', 'get', '/mine')).body.spaces.filter((s) => s.name === name);
      assert.deepStrictEqual([mine.status, mine.stuck], ['closing', true]);
      await call('anna', 'delete', `/${own}/request`).expect(409);
      const number = refusal === 'not_ours' ? 1900000001 : 1900000002;
      const listed = (await call('admin', 'get', '/')).body.providers[0].spaces.find((s) => s.id === own);
      assert.strictEqual(listed.number, number);
      await call('admin', 'delete', `/${own}/request`).expect(204);
      assert.strictEqual((await space(name)).status, 'withdrawn');
      const { rows } = await pool.query(
        'SELECT event_type, message, metadata_json AS details FROM audit_events WHERE target_id = $1',
        [own]
      );
      const [event] = rows.filter((r) => ['SPACE_PUT_AWAY', 'SPACE_REQUEST_WITHDRAWN'].includes(r.event_type));
      assert.strictEqual(event.event_type, 'SPACE_PUT_AWAY');
      assert.match(event.message, /may still be open there/);
      assert.deepStrictEqual([event.details.number, event.details.person], [number, 'spc-anna']);
    }
  });

  it('whose a space was is still known after the account is deleted', async () => {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, 'spc-leaver', $1, 'x', 'user', $2)`,
      [id('leaver'), ORG]
    );
    await made('admin', 'photos', 1900000001);
    for (const status of ['waiting', 'denied', 'withdrawn', 'failed']) {
      await pool.query(
        `INSERT INTO spaces (id, provider_id, name, size_gib, status) SELECT 'spc-none-' || $1, provider_id, 'none-' || $1, 1, $1
           FROM spaces WHERE name = 'photos'`,
        [status]
      );
    }
    await pool.query('UPDATE spaces SET user_id = $1', [id('leaver')]);
    await deleteAccount(id('leaver'), { id: id('admin'), username: 'spc-admin' });
    const { spaces } = (await call('admin', 'get', '/').expect(200)).body.providers[0];
    const shown = spaces.find((s) => s.name === 'photos');
    assert.deepStrictEqual([shown.user_id, shown.username], [null, 'spc-leaver']);
    // Where no file can be, no name stays either, and it goes when the space is put away.
    const named = async () => (await pool.query('SELECT name FROM spaces WHERE person_name IS NOT NULL')).rows;
    assert.deepStrictEqual(await named(), [{ name: 'photos' }]);
    await pool.query("UPDATE spaces SET status = 'closed', missing_at = NOW() WHERE name = 'photos'");
    await call('admin', 'delete', `/${shown.id}/request`).expect(204);
    assert.deepStrictEqual(await named(), []);
  });

  it('an organisation with open spaces is not deleted, because nobody could close them any more', async () => {
    const own = await made('admin', 'mohamed', 1900000001);
    const gone = () => deleteOrganization(ORG, { id: id('admin'), username: 'spc-admin' });
    await assert.rejects(gone, { code: 'open_spaces', status: 409 });
    await call('admin', 'post', `/${own}/close`).expect(204);
    await assert.rejects(gone, { code: 'open_spaces' });
    assert.strictEqual((await pool.query('SELECT 1 FROM organizations WHERE id = $1', [ORG])).rowCount, 1);
  });

  it('orders end, and a space that was made all the same is not lost', async () => {
    await ask('admin', 'mohamed').expect(201);
    const [order] = await orders();
    await pool.query("UPDATE space_orders SET expires_at = NOW() - INTERVAL '1 second'");
    assert.deepStrictEqual(await orders(), []);
    await FileSpaces.lookAfter();
    assert.strictEqual((await space('mohamed')).failure, 'no_answer');
    await answer(order, { done: true, number: 1900000001 }).expect(204);
    assert.strictEqual((await space('mohamed')).status, 'open');
  });

  it('whoever leaves the organisation loses their spaces, and a refused closing is ordered again', async () => {
    await allow('bruno', { free_spaces: 1, free_gib: 10 });
    await made('bruno', 'bruno', 1900000001);
    await ask('bruno', 'later').expect(201);
    await FileSpaces.lookAfter();
    assert.strictEqual((await space('bruno')).status, 'open');
    const { rows } = await pool.query('DELETE FROM memberships WHERE user_id = $1 RETURNING *', [id('bruno')]);
    try {
      await FileSpaces.lookAfter();
      assert.deepStrictEqual([(await space('bruno')).status, (await space('later')).status], ['closing', 'withdrawn']);
      const [close] = await orders();
      await answer(close, { done: false, refusal: 'too_many' }).expect(204);
      await FileSpaces.lookAfter();
      assert.deepStrictEqual(await orders(), []);
      await pool.query("UPDATE space_orders SET created_at = NOW() - INTERVAL '11 minutes'");
      await FileSpaces.lookAfter();
      assert.strictEqual((await orders())[0].kind, 'close');
    } finally {
      const { id: mem, user_id: user, organization_id: org, role } = rows[0];
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        mem,
        user,
        org,
        role
      ]);
    }
  });

  describe('access to the service', () => {
    let service;
    const grants = async () =>
      (await pool.query('SELECT service_id, user_id FROM service_grants ORDER BY user_id')).rows.map((r) => [
        r.service_id,
        r.user_id
      ]);
    const addService = async (name, port) => {
      const { body } = await request(app)
        .post('/api/services')
        .set(as.admin)
        .send({ node_id: 'node-spc', name, kind: 'files_smb', port })
        .expect(201);
      return body.service.id;
    };
    const point = (to) =>
      call('admin', 'patch', `/providers/${provider}`, { service_id: to, current_password: OWN }).expect(204);
    const closed = async (who, own) => {
      await call(who, 'post', `/${own}/close`).expect(204);
      const [close] = await orders();
      await answer(close, { done: true }).expect(204);
    };

    beforeEach(async () => {
      await pool.query(
        `INSERT INTO nodes (id, name, public_key, overlay_ipv4, overlay_ipv6, organization_id, user_id) VALUES ('node-spc', 'nas', 'key-spc', '100.64.41.1', 'fd00:41::1', $1, $2)
         ON CONFLICT DO NOTHING`,
        [ORG, id('admin')]
      );
      service = await addService('Files', 445);
      await point(service);
      await allow('anna', { free_spaces: 2, free_gib: 50 });
    });

    it('comes with the first space and goes with the last', async () => {
      const spaces = [await made('anna', 'one', 1900000001), await made('anna', 'two', 1900000002)];
      assert.deepStrictEqual(await grants(), [[service, id('anna')]]);
      await call('bruno', 'post', `/${spaces[0]}/close`).expect(404);
      await closed('anna', spaces[0]);
      assert.deepStrictEqual(await grants(), [[service, id('anna')]]);
      await closed('anna', spaces[1]);
      assert.deepStrictEqual(await grants(), []);
    });

    it('is told apart from one that was given by hand', async () => {
      await made('anna', 'one', 1900000001);
      const seen = async () =>
        (await request(app).get('/api/services/mine').set(as.anna).expect(200)).body.services.map((s) => s.for_spaces);
      assert.deepStrictEqual(await seen(), [[provider]]);
      const byHand = { subject: 'user', id: id('anna'), minutes: null };
      await request(app).post(`/api/services/${service}/access`).set(as.admin).send(byHand).expect(201);
      assert.deepStrictEqual(await seen(), [undefined]);
    });

    it('goes with the last also when a policy test wants it: nobody is there to be told', async () => {
      await pool.query(
        `INSERT INTO nodes (id, name, public_key, overlay_ipv4, overlay_ipv6, organization_id, user_id) VALUES ('node-spc-anna', 'annas', 'key-spc-anna', '100.64.41.20', 'fd00:41::20', $1, $2)`,
        [ORG, id('anna')]
      );
      await pool.query('UPDATE organizations SET default_policy = $2 WHERE id = $1', [ORG, 'deny']);
      const own = await made('anna', 'one', 1900000001);
      try {
        await pool.query(
          `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
           VALUES ('apt-spc', $1, '100.64.41.20', '100.64.41.1', 'TCP', 445, 'ACCEPT')`,
          [ORG]
        );
        await closed('anna', own);
        assert.deepStrictEqual(await grants(), []);
      } finally {
        await pool.query("DELETE FROM acl_policy_tests WHERE id = 'apt-spc'");
        await pool.query("DELETE FROM nodes WHERE id = 'node-spc-anna'");
        await pool.query('UPDATE organizations SET default_policy = $2 WHERE id = $1', [ORG, 'open']);
      }
    });

    it('goes with the file server, and moves with its service', async () => {
      await made('anna', 'one', 1900000001);
      const other = await addService('Other', 446);
      await point(other);
      assert.deepStrictEqual(await grants(), [[other, id('anna')]]);
      await point(null);
      assert.deepStrictEqual(await grants(), []);
      await point(service);
      assert.deepStrictEqual(await grants(), [[service, id('anna')]]);
      await call('admin', 'delete', `/providers/${provider}`).expect(204);
      assert.deepStrictEqual(await grants(), []);
    });

    it('what an administrator gives or takes by hand is left alone', async () => {
      const own = await made('anna', 'one', 1900000001);
      const { rows } = await pool.query('SELECT id FROM service_grants');
      await request(app).delete(`/api/services/${service}/access/${rows[0].id}`).set(as.admin).expect(200);
      await made('anna', 'two', 1900000002);
      await closed('anna', own);
      await FileSpaces.lookAfter();
      assert.deepStrictEqual(await grants(), [], 'taken away');
      await request(app)
        .post(`/api/services/${service}/access`)
        .set(as.admin)
        .send({ subject: 'user', id: id('anna'), minutes: null })
        .expect(201);
      await call('admin', 'delete', `/providers/${provider}`).expect(204);
      assert.deepStrictEqual(await grants(), [[service, id('anna')]], 'given');
    });

    it('an end that an administrator set is not undone by the space', async () => {
      const give = (who, minutes) =>
        request(app)
          .post(`/api/services/${service}/access`)
          .set(as.admin)
          .send({ subject: 'user', id: id(who), minutes })
          .expect(201);
      const runOut = async () => {
        await pool.query(
          "UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second' WHERE expires_at IS NOT NULL"
        );
        await ServiceAccess.endExpired();
        await FileSpaces.lookAfter();
      };
      await allow('bruno', { free_spaces: 1, free_gib: 50 });
      await made('anna', 'one', 1900000001);
      await give('anna', 60);
      await give('bruno', 60);
      await runOut();
      assert.deepStrictEqual(await grants(), []);
      await made('bruno', 'two', 1900000002);
      assert.deepStrictEqual(await grants(), [[service, id('bruno')]], 'a visit from before the space does not count');
      await give('anna', null);
      assert.strictEqual((await grants()).length, 2);
    });

    it('does not touch an access that was given at the same moment', async () => {
      const wanted = { subject: 'user', id: id('anna'), minutes: 60 };
      const actor = { actorId: null, seesHidden: true };
      await ServiceAccess.grant(ORG, service, wanted, actor);
      await ServiceAccess.grant(ORG, service, { ...wanted, minutes: null, forSpace: true }, actor);
      const { rows } = await pool.query('SELECT expires_at FROM service_grants');
      assert.ok(rows.length === 1 && rows[0].expires_at);
      assert.strictEqual((await pool.query('SELECT 1 FROM space_grants')).rowCount, 0);
    });

    it('a service on a hidden device is not there for whoever may not know of it', async () => {
      await made('anna', 'one', 1900000001);
      const hidden = await addService('Hidden', 447);
      await pool.query(
        `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-spc', $1, 'hidden', 'spc-hidden', TRUE)`,
        [ORG]
      );
      await pool.query("UPDATE nodes SET compartment_id = 'cmp-spc' WHERE id = 'node-spc'");
      try {
        const wanted = { name: 'Two', host: 'two', max_gib: 5, service_id: hidden, current_password: OWN };
        await call('admin', 'post', '/providers', wanted).expect(404);
        await call('admin', 'patch', `/providers/${provider}`, {
          service_id: hidden,
          current_password: OWN
        }).expect(404);
        assert.deepStrictEqual(await grants(), [[service, id('anna')]]);
        const [listed] = (await call('admin', 'get', '/').expect(200)).body.providers;
        assert.deepStrictEqual([listed.service_id, listed.service_hidden], [null, true]);
      } finally {
        await pool.query("UPDATE nodes SET compartment_id = NULL WHERE id = 'node-spc'");
        await pool.query("DELETE FROM compartments WHERE id = 'cmp-spc'");
      }
    });

    it('a suspended account loses its spaces and the access', async () => {
      await made('anna', 'one', 1900000001);
      await pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [id('anna')]);
      try {
        await FileSpaces.lookAfter();
        assert.strictEqual((await space('one')).status, 'closing');
        assert.strictEqual((await orders())[0].kind, 'close');
        assert.deepStrictEqual(await grants(), []);
      } finally {
        await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [id('anna')]);
        as.anna = {
          Authorization: `Bearer ${await issueConsoleTestToken({ sub: id('anna'), id: id('anna'), username: 'spc-anna', role: 'user', organization_id: ORG })}`
        };
      }
    });
  });

  it('where people are sent is not changed with a session alone', async () => {
    const change = (body) => call('admin', 'patch', `/providers/${provider}`, body);
    await change({ host: 'evil.example' }).expect(400);
    await change({ host: 'evil.example', current_password: 'wrong' }).expect(400);
    await change({ service_id: null }).expect(400);
    await change({ everyone_may_ask: true }).expect(400);
    await change({ everyone_may_ask: false }).expect(204);
    await change({ name: 'Home' }).expect(204);
    const host = async () => (await pool.query('SELECT host FROM space_providers')).rows[0].host;
    assert.strictEqual(await host(), 'fs.example.org');
    await change({ host: 'nas.example.org', current_password: OWN }).expect(204);
    assert.strictEqual(await host(), 'nas.example.org');
  });

  it('a password is not used up when nobody waits any more', async () => {
    const own = await made('admin', 'mohamed', 1900000001);
    const signal = AbortSignal.abort();
    await assert.rejects(FileSpaces.firstPassword(ORG, own, id('admin'), { signal }), { code: 'password_no_answer' });
    assert.deepStrictEqual(await orders(), []);
    assert.strictEqual((await space('mohamed')).password_at, null);
  });
});
