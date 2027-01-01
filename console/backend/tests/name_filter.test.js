// The filter for names (ADR 0072): who chooses, what a device is told, how the lists come here, and what is not kept.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const zlib = require('zlib');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const NameLists = require('../services/NameLists');
const NetmapService = require('../services/NetmapService');

const ORG = 'org-default';
const FILTER = '/api/name-filter';

/** A published list with enough names to be one. */
const listOf = (...names) =>
  ['# Title: a list', '', ...names, ...Array.from({ length: 1200 }, (_, i) => `host${i}.ads.example`)].join('\n');

describe('the names in a published list', () => {
  it('are taken once each, and what is no name is not', () => {
    const text =
      '# x\nB.example\n\na.example\r\nb.example\ncom\n0.0.0.0 c.example\n<html>\n*.d.example\nok_1.example\n';
    assert.deepStrictEqual(NameLists.namesIn(text), ['a.example', 'b.example', 'ok_1.example']);
  });
});

describe('the filter for names', () => {
  let db;
  let pool;
  let app;
  let gateway;
  let laptop;
  let old;
  let published;
  let asked;
  const as = {};
  const real = global.fetch;
  const send = (who, method, url, body) => request(app)[method](url).set(as[who]).send(body);
  const choose = (node, body, who = 'admin') => send(who, 'put', `${FILTER}/devices/${node.id}`, body);
  const mapOf = async (node) => (await NetmapService.buildNetmap(node.id)).self.name_filter;
  const due = () => pool.query('UPDATE name_lists SET next_at = NOW()');
  const deviceIn = (res, node) => res.body.devices.find((d) => d.id === node.id);

  async function enrol(name, ...capabilities) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false, capabilities }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET name = $2 WHERE id = $1', [id, name]);
    return { id, credential: res.body.credential };
  }

  const beat = (node, name_filter) =>
    request(app).post('/v4/control/heartbeat').set('Authorization', `Bearer ${node.credential}`).send({
      node_id: node.id,
      endpoints: [],
      active_circuits: 0,
      cpu_usage_pct: 0,
      memory_usage_mb: 0,
      name_filter
    });

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const role of ['admin', 'auditor', 'member']) {
      const id = `names-${role}`;
      await pool.query(
        "INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', 'user', $2)",
        [id, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $1, $2, $3)', [
        id,
        ORG,
        role
      ]);
      const token = await issueConsoleTestToken({ sub: id, id, username: id, role: 'user', organization_id: ORG });
      as[role] = { Authorization: `Bearer ${token}` };
    }
    gateway = await enrol('home', 'name-filter-v1');
    laptop = await enrol('laptop', 'name-filter-v1');
    old = await enrol('old');
    await pool.query("UPDATE nodes SET profile_gateway_endpoint = 'gw.example.net:51820' WHERE id = ANY($1)", [
      [gateway.id, old.id]
    ]);
  });

  beforeEach(async () => {
    asked = [];
    published = {
      'light-onlydomains.txt': { text: listOf('tracker.example'), etag: '"1"' },
      'tif.medium-onlydomains.txt': { text: listOf('danger.example'), etag: '"1"' }
    };
    global.fetch = async (url, options = {}) => {
      if (!String(url).startsWith('https://raw.githubusercontent.com/')) return real(url, options);
      const { pathname } = new URL(url);
      asked.push({ url: String(url), headers: options.headers });
      const file = published[pathname.split('/').at(-1)];
      if (!file) return new Response('not here', { status: 404 });
      if (options.headers['If-None-Match'] === file.etag) return new Response(null, { status: 304 });
      return new Response(file.text, { headers: { etag: file.etag } });
    };
    await pool.query('DELETE FROM name_filters');
    await pool.query('DELETE FROM name_lists');
    await pool.query("UPDATE organizations SET name_lists = '{ads,danger}', name_exceptions = '{}'");
  });

  afterEach(() => {
    global.fetch = real;
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('tells a person whose names a filter at home sees', async () => {
    assert.strictEqual((await choose(gateway, { mode: 'own', resolver: '192.168.7.5' })).status, 200);
    await pool.query(
      `INSERT INTO nodes (id, user_id, name, public_key, role, organization_id, overlay_ipv4, overlay_ipv6, device_kind, gateway_node_id)
       VALUES ('names-phone', 'names-member', 'phone', $1, 'CLIENT_ORIGIN', $2, '100.91.0.9', 'fd91::9', 'profile', $3)`,
      [crypto.randomBytes(32).toString('hex'), ORG, gateway.id]
    );
    const mine = async (who) => (await send(who, 'get', `${FILTER}/mine`)).body;
    try {
      assert.deepStrictEqual(
        [await mine('member'), await mine('admin')],
        [
          { devices: ['phone'], domains: [] },
          { devices: [], domains: [] }
        ]
      );
      await choose(gateway, { mode: 'lists' });
      assert.deepStrictEqual(await mine('member'), { devices: [], domains: [] });
    } finally {
      await pool.query("DELETE FROM nodes WHERE id = 'names-phone'");
      await choose(gateway, { mode: 'none' });
    }
  });

  it('is off, and asks nobody, until an administrator turns it on', async () => {
    await NameLists.sweep();
    assert.deepStrictEqual(asked, []);
    assert.strictEqual(await mapOf(gateway), undefined);
    const res = await send('auditor', 'get', FILTER);
    assert.strictEqual(res.status, 200);
    // A laptop answers names for nobody else.
    assert.deepStrictEqual(
      res.body.devices.filter((d) => !d.name.startsWith('US-')).map((d) => [d.name, d.ready, d.mode]),
      [
        ['home', true, 'none'],
        ['old', false, 'none']
      ]
    );
  });

  it('is for administrators to change, and for members not to see', async () => {
    assert.strictEqual((await send('member', 'get', FILTER)).status, 403);
    for (const who of ['member', 'auditor']) {
      assert.strictEqual((await choose(gateway, { mode: 'lists' }, who)).status, 403);
      assert.strictEqual((await send(who, 'put', FILTER, { exceptions: ['a.example'] })).status, 403);
    }
  });

  it('gives the device the lists that this server fetched, by their hash', async () => {
    assert.strictEqual((await choose(gateway, { mode: 'lists' })).status, 200);
    assert.deepStrictEqual((await mapOf(gateway)).lists, []);
    await NameLists.sweep();
    assert.strictEqual(asked.length, 2);

    const told = await mapOf(gateway);
    assert.strictEqual(told.lists.length, 2);
    // The way to the network itself is never closed.
    assert.ok(told.allowed.includes('gw.example.net'));
    const texts = [];
    for (const sha256 of told.lists) {
      const res = await request(app)
        .post('/v4/control/name-list')
        .set('Authorization', `Bearer ${gateway.credential}`)
        .send({ sha256 })
        .buffer()
        .parse((r, done) => {
          const parts = [];
          r.on('data', (d) => parts.push(d)).on('end', () => done(null, Buffer.concat(parts)));
        });
      assert.strictEqual(res.status, 200);
      const text = zlib.gunzipSync(res.body);
      assert.strictEqual(crypto.createHash('sha256').update(text).digest('hex'), sha256);
      texts.push(text.toString());
    }
    assert.match(texts[0], /^# By HaGeZi, under the GPL-3\.0/m);
    assert.match(texts[0], /^tracker\.example$/m);
    assert.match(texts[1], /^danger\.example$/m);
    assert.strictEqual(await mapOf(laptop), undefined);
  });

  it('gives a list to a device of the network and to nobody else', async () => {
    const sha256 = 'a'.repeat(64);
    assert.strictEqual((await request(app).post('/v4/control/name-list').send({ sha256 })).status, 401);
    const ask = (body) =>
      request(app).post('/v4/control/name-list').set('Authorization', `Bearer ${gateway.credential}`).send(body);
    assert.strictEqual((await ask({ sha256 })).status, 404);
    assert.strictEqual((await ask({ sha256: '../x' })).status, 400);
  });

  it('asks for a list once a day, and takes the devices to a newer one', async () => {
    await choose(gateway, { mode: 'lists' });
    await NameLists.sweep();
    await NameLists.sweep();
    assert.strictEqual(asked.length, 2);
    const before = await mapOf(gateway);
    const version = async () => (await NetmapService.buildNetmap(gateway.id)).version;
    const was = await version();

    await due();
    await NameLists.sweep();
    assert.strictEqual(asked.at(-1).headers['If-None-Match'], '"1"');
    assert.deepStrictEqual(await mapOf(gateway), before);
    assert.strictEqual(await version(), was);

    published['light-onlydomains.txt'] = { text: listOf('newer.example'), etag: '"2"' };
    await due();
    await NameLists.sweep();
    assert.notDeepStrictEqual((await mapOf(gateway)).lists, before.lists);
    assert.ok((await version()) > was);
  });

  it('keeps the list it has when the next one is broken, and says so', async () => {
    await choose(gateway, { mode: 'lists' });
    await NameLists.sweep();
    const before = await mapOf(gateway);
    for (const broken of [
      { text: 'a.example\n', etag: '"2"' },
      { text: '<html>\n'.repeat(5000), etag: '"3"' },
      undefined
    ]) {
      published['light-onlydomains.txt'] = broken;
      await due();
      await NameLists.sweep();
      assert.deepStrictEqual(await mapOf(gateway), before);
      const { body } = await send('admin', 'get', FILTER);
      assert.deepStrictEqual(
        body.lists.map((l) => [l.id, l.on, l.failing]),
        [
          ['ads', true, true],
          ['ads_strict', false, false],
          ['danger', true, false]
        ]
      );
    }
  });

  it('goes on with the list it has until the stricter one is here, and back', async () => {
    await choose(gateway, { mode: 'lists' });
    await NameLists.sweep();
    const before = (await mapOf(gateway)).lists;
    await send('admin', 'put', FILTER, { lists: ['ads_strict', 'danger'] });
    assert.deepStrictEqual((await mapOf(gateway)).lists, before);
    await NameLists.sweep(); // it is not published yet
    assert.deepStrictEqual((await mapOf(gateway)).lists, before);
    published['pro-onlydomains.txt'] = { text: listOf('strict.example'), etag: '"1"' };
    await due();
    await NameLists.sweep();
    const strict = (await mapOf(gateway)).lists;
    assert.strictEqual(strict.length, 2);
    assert.strictEqual(strict.filter((l) => before.includes(l)).length, 1, 'only the one for ads is another');
    await NameLists.sweep();
    const kept = async () => (await pool.query('SELECT id FROM name_lists ORDER BY id')).rows.map((r) => r.id);
    assert.deepStrictEqual(await kept(), ['ads_strict', 'danger']);
    await send('admin', 'put', FILTER, { lists: ['ads', 'danger'] });
    assert.deepStrictEqual((await mapOf(gateway)).lists, strict);
    await NameLists.sweep();
    assert.deepStrictEqual((await mapOf(gateway)).lists, before);
    await send('admin', 'put', FILTER, { lists: [] });
    assert.deepStrictEqual((await mapOf(gateway)).lists, []);
  });

  it('drops the lists that nobody uses any more', async () => {
    await choose(gateway, { mode: 'lists' });
    await NameLists.sweep();
    await send('admin', 'put', FILTER, { lists: ['danger'] });
    assert.strictEqual((await mapOf(gateway)).lists.length, 1);
    await NameLists.sweep();
    assert.deepStrictEqual((await pool.query('SELECT id FROM name_lists')).rows, [{ id: 'danger' }]);
    await choose(gateway, { mode: 'none' });
    assert.strictEqual(await mapOf(gateway), undefined);
    await NameLists.sweep();
    assert.strictEqual((await pool.query('SELECT id FROM name_lists')).rowCount, 0);
  });

  it('passes the questions to the filter of the home, and then uses no list', async () => {
    const res = await choose(gateway, { mode: 'own', resolver: ' 192.168.7.5 ' });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await mapOf(gateway), { resolver: '192.168.7.5:53' });
    await NameLists.sweep();
    assert.deepStrictEqual(asked, []);
    assert.strictEqual((await choose(gateway, { mode: 'own', resolver: '10.0.0.2:5353' })).status, 200);
    assert.deepStrictEqual(await mapOf(gateway), { resolver: '10.0.0.2:5353' });
  });

  it('takes no filter outside the home network', async () => {
    for (const resolver of [
      '9.9.9.9',
      '127.0.0.1',
      '100.100.100.100',
      '169.254.1.1',
      '192.168.7.5:0',
      '192.168.7.5:70000',
      '192.168.7',
      'adguard.home',
      '',
      null,
      ['192.168.7.5']
    ]) {
      const res = await choose(gateway, { mode: 'own', resolver });
      assert.strictEqual(res.status, 400, String(resolver));
      assert.strictEqual(res.body.code, 'not_a_home_address');
    }
    assert.strictEqual(await mapOf(gateway), undefined);
  });

  it('refuses a device that cannot filter', async () => {
    const res = await choose(old, { mode: 'lists' });
    assert.deepStrictEqual([res.status, res.body.code], [409, 'device_too_old']);
    assert.strictEqual((await choose(laptop, { mode: 'lists' })).status, 404);
    assert.strictEqual((await choose({ id: 'nobody' }, { mode: 'lists' })).status, 404);
    assert.strictEqual((await choose(gateway, { mode: 'all' })).status, 400);
  });

  it('takes exceptions the way people write them', async () => {
    await choose(gateway, { mode: 'lists' });
    const res = await send('admin', 'put', FILTER, {
      exceptions: ['https://Shop.Example/cart?x=1', '*.good.example', 'shop.example']
    });
    assert.deepStrictEqual(res.body.exceptions, ['good.example', 'shop.example']);
    assert.ok((await mapOf(gateway)).allowed.includes('shop.example'));
    const other = await send('admin', 'put', FILTER, { exceptions: ['Bücher.example'] });
    assert.deepStrictEqual(other.body.exceptions, ['bücher.example']);
    assert.ok((await mapOf(gateway)).allowed.includes('xn--bcher-kva.example'));
    for (const exceptions of [['com'], ['a b.example'], [7], 'x', Array(501).fill('a.example')]) {
      assert.strictEqual((await send('admin', 'put', FILTER, { exceptions })).status, 400);
    }
    assert.strictEqual((await send('admin', 'put', FILTER, { lists: ['constructor'] })).status, 400);
  });

  it('shows what the device says of its filter', async () => {
    await choose(gateway, { mode: 'lists' });
    assert.strictEqual((await beat(gateway, { state: 'on', entries: 1234 })).status, 200);
    let device = deviceIn(await send('admin', 'get', FILTER), gateway);
    assert.deepStrictEqual([device.state, device.entries], ['on', 1234]);
    // A device speaks for itself only, and only when it has a filter.
    await beat(laptop, { state: 'silent' });
    assert.strictEqual((await pool.query('SELECT 1 FROM name_filters')).rowCount, 1);
    // Another choice starts from nothing.
    device = deviceIn(await choose(gateway, { mode: 'own', resolver: '192.168.7.5' }), gateway);
    assert.deepStrictEqual([device.state, device.entries], [null, 0]);
    assert.strictEqual((await beat(gateway, { state: 'watching www.example.org' })).status, 400);
  });

  it('writes who chose what in the history', async () => {
    await choose(gateway, { mode: 'own', resolver: '192.168.7.5' });
    await send('admin', 'put', FILTER, { exceptions: ['shop.example'] });
    await settleAuditWrites();
    const { rows } = await pool.query(
      "SELECT event_type, message FROM audit_events WHERE event_type LIKE 'NAME_FILTER%' ORDER BY created_at DESC, id DESC LIMIT 2"
    );
    assert.deepStrictEqual(rows.map((r) => r.event_type).sort(), ['NAME_FILTER_CHANGED', 'NAME_FILTER_CHOSEN']);
    assert.ok(rows.some((r) => r.message === 'home asks the filter at 192.168.7.5:53'));
  });
});
