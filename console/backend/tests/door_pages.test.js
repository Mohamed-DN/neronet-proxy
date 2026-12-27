// Pages over https (ADR 0064): who opens them, what its door is told, and when they are closed.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const NetmapService = require('../services/NetmapService');
const SignedDeviceList = require('../services/SignedDeviceList');

const ORG = 'org-default';
const PASSWORD = 'a password of the administrator';
const KEY = 'ab'.repeat(32);

describe('pages over https', () => {
  let db;
  let pool;
  let app;
  let admin;
  let home;
  let other;
  let laptop;

  async function enrol(name, ...capabilities) {
    const res = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: {
        enabled: false,
        capabilities: ['service-names-v1', 'service-address-v1', ...capabilities],
        lan_networks: ['192.168.1.0/24']
      }
    });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const id = res.body.assigned_node_id;
    await pool.query('UPDATE nodes SET name = $2 WHERE id = $1', [id, name]);
    return { id, credential: res.body.credential };
  }

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-door', 'usr-door', 'usr-door', $2, 'admin', $1)`,
      [ORG, await bcrypt.hash(PASSWORD, 4)]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-door', 'usr-door', $1, 'admin')",
      [ORG]
    );
    const token = await issueConsoleTestToken({
      sub: 'usr-door',
      id: 'usr-door',
      username: 'usr-door',
      role: 'admin',
      organization_id: ORG
    });
    admin = { Authorization: `Bearer ${token}` };
    home = await enrol('home', 'https-door-v1', 'lan-share-v1');
    other = await enrol('other', 'https-door-v1');
    laptop = await enrol('laptop');
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM services');
    await pool.query(
      "UPDATE organizations SET search_domain = 'casa.example.com', door_node_id = NULL, default_policy = 'deny' WHERE id = $1",
      [ORG]
    );
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const put = (path, body) => request(app).put(`/api/services${path}`).set(admin).send(body);
  const choose = (id, extra = { current_password: PASSWORD }) => put('/door', { node_id: id, ...extra });
  const add = (extra = {}) =>
    request(app)
      .post('/api/services')
      .set(admin)
      .send({
        node_id: home.id,
        name: 'Photos',
        kind: 'web',
        port: 2342,
        page: true,
        access: [{ subject: 'device', id: laptop.id, minutes: null }],
        ...extra
      });
  const code = (res) => [res.status, res.body.code];
  const pages = async (id = home.id) => (await NetmapService.buildNetmap(id)).self.door_pages;
  const names = async (id = laptop.id) => (await NetmapService.buildNetmap(id)).dns.services || [];
  const listed = async () => (await request(app).get('/api/services').set(admin)).body.services[0];
  async function page(extra) {
    if ((await choose(home.id)).status !== 200) assert.fail('no door');
    const res = await add(extra);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.service.id;
  }
  const beat = (node, doorPages) =>
    request(app)
      .post('/v4/control/heartbeat')
      .set('Authorization', `Bearer ${node.credential}`)
      .send({ node_id: node.id, door_pages: doorPages });

  it('are opened by the device an administrator chose, and by no other', async () => {
    assert.deepStrictEqual(code(await add()), [409, 'no_door']);
    // Whose device it is stands beside it: whoever has the door can read what passes.
    await pool.query("UPDATE nodes SET person_user_id = 'usr-door', person_source = 'assigned' WHERE id = $1", [
      other.id
    ]);
    const before = (await request(app).get('/api/services/door').set(admin)).body;
    assert.deepStrictEqual(
      [before.node_id, before.devices.map((d) => [d.name, d.owner])],
      [
        null,
        [
          ['home', undefined],
          ['other', 'usr-door']
        ]
      ]
    );

    assert.deepStrictEqual(code(await choose(home.id, {})), [400, 'own_password_needed']);
    assert.deepStrictEqual(code(await choose(home.id, { current_password: 'no' })), [400, 'own_password_wrong']);
    assert.deepStrictEqual(code(await choose(laptop.id)), [409, 'not_a_door']);
    const chosen = await choose(home.id);
    assert.deepStrictEqual(
      [chosen.status, chosen.body.name, chosen.body.ready, chosen.body.ending, chosen.body.ending_public],
      [200, 'home', true, 'casa.example.com', true]
    );
    assert.deepStrictEqual(code(await add({ node_id: other.id })), [409, 'door_elsewhere']);
    assert.strictEqual((await add()).status, 201);
    assert.strictEqual((await pages()).length, 1);
    assert.strictEqual(await pages(other.id), undefined);
    assert.strictEqual(await pages(laptop.id), undefined);
    // Nobody has to confirm that a door is closed.
    assert.strictEqual((await choose(null, {})).status, 200);
    assert.strictEqual(await pages(), undefined);
  });

  it('say that a device has the door which the administrator may not know of', async () => {
    await choose(home.id);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-door-vault', $1, 'Vault', 'vault', TRUE)`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-door-vault' WHERE id = $1", [home.id]);
    const of = (sight) => require('../services/DoorPages').doorOf(ORG, { sight });
    try {
      const said = await of('standard');
      assert.deepStrictEqual([said.node_id, said.hidden, said.devices.map((d) => d.name)], [null, true, ['other']]);
      const all = await of('root');
      assert.deepStrictEqual([all.name, all.hidden], ['home', false]);
    } finally {
      await pool.query('UPDATE nodes SET compartment_id = NULL WHERE id = $1', [home.id]);
    }
  });

  it('lead to the program, and say 443 to who may open it', async () => {
    const id = await page();
    assert.deepStrictEqual(await pages(), [
      { id, name: 'photos.casa.example.com', scheme: 'http', address: '127.0.0.1:2342' }
    ]);
    const [name] = await names();
    assert.deepStrictEqual([name.name, name.port, name.at_port, name.page], ['photos.casa.example.com', 2342, 443, id]);
    assert.deepStrictEqual(await names(other.id), []);

    const { rows } = await pool.query('SELECT id, overlay_ipv4 FROM nodes');
    const from = rows.find((n) => n.id === laptop.id).overlay_ipv4;
    const verdict = async (port) =>
      (
        await AclEngine.simulatePacket({
          source_ip: from,
          destination_ip: name.at,
          protocol: 'TCP',
          port,
          defaultPolicy: 'deny',
          organizationId: ORG
        })
      ).verdict;
    assert.deepStrictEqual([await verdict(443), await verdict(80), await verdict(2342)], ['ACCEPT', 'ACCEPT', 'DROP']);

    await put(`/${id}`, { page: false });
    const [plain] = await names();
    assert.deepStrictEqual([plain.at_port, plain.page], [2342, undefined]);
  });

  it('are shown to a person as what they type', async () => {
    await page({ access: [{ subject: 'everyone', minutes: null }] });
    const [mine] = (await request(app).get('/api/services/mine').set(admin)).body.services;
    assert.deepStrictEqual([mine.kind, mine.host, mine.port], ['web_secure', 'photos.casa.example.com', 443]);
  });

  it('also open a thing of the home network', async () => {
    await page({ lan_host: '192.168.1.50', lan_port: 80, port: undefined });
    assert.strictEqual((await pages())[0].address, '192.168.1.50:80');
  });

  it('close with the network that their device no longer offers', async () => {
    await page({ lan_host: '192.168.1.50', lan_port: 80, port: undefined });
    assert.deepStrictEqual([(await listed()).page.open, (await names())[0].at_port], [true, 443]);
    try {
      for (const networks of [[], ['192.168.2.0/24']]) {
        await pool.query('UPDATE nodes SET lan_networks = $2 WHERE id = $1', [home.id, networks]);
        assert.strictEqual(await pages(), undefined);
        assert.deepStrictEqual([(await listed()).page.open, (await names())[0].at_port], [false, 80]);
        assert.strictEqual((await listed()).device_networks, undefined);
      }
    } finally {
      await pool.query("UPDATE nodes SET lan_networks = '{192.168.1.0/24}' WHERE id = $1", [home.id]);
    }
  });

  it('need a public ending, and close when it becomes a private one', async () => {
    await page();
    await pool.query("UPDATE organizations SET search_domain = 'casa.internal' WHERE id = $1", [ORG]);
    assert.strictEqual(await pages(), undefined);
    assert.strictEqual((await names())[0].at_port, 2342);
    assert.deepStrictEqual(code(await add({ name: 'Notes', port: 81 })), [409, 'private_ending']);
  });

  it('are web pages and nothing else', async () => {
    const id = await page();
    for (const wrong of [{ kind: 'ssh' }, { kind: 'web', port: 445 }, { protocol: 'UDP' }]) {
      assert.deepStrictEqual(
        code(await add({ name: 'x', port: 99, ...wrong })),
        [400, 'not_a_page'],
        JSON.stringify(wrong)
      );
      if (wrong.kind !== 'ssh') assert.deepStrictEqual(code(await put(`/${id}`, wrong)), [400, 'not_a_page']);
    }
    // What becomes another kind of thing is no page any more.
    assert.strictEqual((await put(`/${id}`, { kind: 'ssh' })).status, 200);
    assert.strictEqual(await pages(), undefined);
  });

  it('are on the list the owner signs, unless a device that checks it would refuse them', async () => {
    const id = await page();
    const signed = async () => {
      const out = await SignedDeviceList.exportFor(ORG);
      return [out.devices.find((d) => d.node_id === home.id).pages, out.pages_wait_for];
    };
    const { rows } = await pool.query('SELECT HOST(mesh_address) AS at FROM services WHERE id = $1', [id]);
    const expected = [{ name: 'photos.casa.example.com', at: rows[0].at, scheme: 'http', address: '127.0.0.1:2342' }];
    assert.deepStrictEqual(await signed(), [expected, []]);
    const { node_capabilities: before } = (
      await pool.query('SELECT node_capabilities FROM nodes WHERE id = $1', [laptop.id])
    ).rows[0];
    const knows = (...capabilities) =>
      pool.query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [laptop.id, [...before, ...capabilities]]);
    try {
      await knows('signed-membership-v1');
      assert.deepStrictEqual(await signed(), [undefined, ['laptop']]);
      await knows('signed-membership-v1', 'signed-pages-v1');
      assert.deepStrictEqual(await signed(), [expected, []]);
    } finally {
      await knows();
    }
    // A page the owner did not sign is said to be one.
    await beat(home, [{ id, state: 'unsigned' }]);
    assert.strictEqual((await listed()).page.state, 'unsigned');
  });

  it('that speak https themselves wait for an administrator to accept their key', async () => {
    const id = await page({ kind: 'web_secure', port: 8443 });
    assert.deepStrictEqual([(await pages())[0].scheme, (await pages())[0].keys], ['https', undefined]);
    assert.strictEqual((await beat(home, [{ id, state: 'other_key', key: KEY }])).status, 200);
    const { OPEN } = require('../services/AlertService');
    assert.ok(
      !(await pool.query(OPEN, [false, []])).rows.some((r) => r.kind === 'page'),
      'the first key rings nowhere'
    );
    assert.deepStrictEqual((await listed()).page, {
      open: true,
      state: 'other_key',
      keys: [],
      seen_key: KEY,
      other_origins: false
    });
    // Only the door of the page speaks for it.
    await beat(other, [{ id, state: 'answers' }]);
    assert.strictEqual((await listed()).page.state, 'other_key');

    const accept = (keys, extra = { current_password: PASSWORD }) => put(`/${id}/page-keys`, { keys, ...extra });
    assert.deepStrictEqual(code(await accept([KEY], {})), [400, 'own_password_needed']);
    for (const wrong of [[], ['zz'], [KEY, KEY, KEY], KEY]) {
      assert.deepStrictEqual(code(await accept(wrong)), [400, 'invalid_key']);
    }
    assert.strictEqual((await accept([KEY.toUpperCase().match(/../g).join(':')])).status, 200);
    assert.deepStrictEqual((await pages())[0].keys, [KEY]);

    // The first key is asked for in the console. Another one than was accepted closes the page, and rings.
    const told = async () =>
      (await pool.query(OPEN, [false, []])).rows.filter((r) => r.kind === 'page').map((r) => r.subject);
    assert.deepStrictEqual(await told(), []);
    await beat(home, [{ id, state: 'other_key', key: 'ab'.repeat(32) }]);
    const first = await told();
    assert.strictEqual(first.length, 1);
    await beat(home, [{ id, state: 'other_key', key: 'cd'.repeat(32) }]);
    assert.notDeepStrictEqual(await told(), first, 'a third key is news again');
    await beat(home, [{ id, state: 'answers' }]);
    assert.deepStrictEqual(await told(), []);

    // A name in the console changes nothing; another program is looked at again.
    await put(`/${id}`, { name: 'Pictures' });
    assert.deepStrictEqual((await pages())[0].keys, [KEY]);
    await put(`/${id}`, { port: 8444 });
    assert.strictEqual((await pages())[0].keys, undefined);
  });
});
