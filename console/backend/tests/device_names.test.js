// Devices used to be listed as "Go-Node-1a2b3c4d" with no way to change it in the console: the
// name now comes from the key that enrolled the device, and an administrator can change it.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createOrgFixture } = require('./helpers/orgFixture');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { parseDeviceName } = require('../utils/deviceName');
const { createApp } = require('../server');

describe('names of devices', () => {
  let dbHelper;
  let pool;
  let app;
  let fx;
  const auth = (name) => ({ Authorization: `Bearer ${fx.tokens[name]}` });

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    fx = await createOrgFixture(pool);
  });

  after(async () => {
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  async function enrol(deviceName) {
    const key = await request(app)
      .post('/api/preauth-keys')
      .set(auth('adminA'))
      .send(deviceName === undefined ? {} : { device_name: deviceName });
    assert.strictEqual(key.status, 201, JSON.stringify(key.body));
    const joined = await register(app, { public_key_hex: nodeKey(), preauth_key: key.body.secret, capability: {} });
    assert.strictEqual(joined.status, 200, JSON.stringify(joined.body));
    const row = await pool.query('SELECT id, name FROM nodes WHERE id = $1', [joined.body.assigned_node_id]);
    return row.rows[0];
  }
  const rename = (id, name, who = 'adminA') => request(app).put(`/api/nodes/${id}`).set(auth(who)).send({ name });
  const netmapVersion = async () =>
    Number((await pool.query("SELECT epoch FROM mesh_epochs WHERE name = 'netmap'")).rows[0].epoch);

  it('gives a device the name of the key it joined with, and tells two of a kind apart', async () => {
    assert.strictEqual((await enrol('Office NAS')).name, 'Office NAS');
    assert.strictEqual((await enrol('office nas')).name, 'office nas 2');
  });

  it('keeps the old name for a key that carries none', async () => {
    assert.match((await enrol()).name, /^Go-Node-[0-9a-f]{8}$/);
  });

  it('refuses a key with a name that is not one', async () => {
    for (const device_name of ['', '   ', 'x'.repeat(65), 'a\u202eb', '\u3164', 'NAS\u3164', '\u2800', '--', 7]) {
      const res = await request(app).post('/api/preauth-keys').set(auth('adminA')).send({ device_name });
      assert.strictEqual(res.status, 400, JSON.stringify(device_name));
      assert.strictEqual(res.body.code, 'invalid_name');
    }
  });

  it('renames a device, tells the peers and leaves an audit row', async () => {
    const node = await enrol('Printer');
    const version = await netmapVersion();
    const res = await rename(node.id, '  Label   printer ');
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.node.name, 'Label printer');
    assert.ok((await netmapVersion()) > version, 'the peers hold the old name until the version moves');
    await settleAuditWrites();
    const audit = await pool.query("SELECT message FROM audit_events WHERE event_type = 'NODE_RENAMED'");
    assert.deepStrictEqual(
      audit.rows.map((r) => r.message),
      ['Device Printer renamed to Label printer']
    );
  });

  it('refuses a name another device of the organisation has, and an unusable one', async () => {
    const node = await enrol('Scanner');
    const taken = await rename(node.id, 'OFFICE-NAS');
    assert.strictEqual(taken.status, 409);
    assert.strictEqual(taken.body.code, 'name_in_use');
    assert.strictEqual((await rename(node.id, '  ')).body.code, 'invalid_name');
    assert.strictEqual((await rename(node.id, 'Scanner')).status, 200, 'its own name is not taken');
  });

  it('refuses the mesh name a renamed device of the WireGuard app keeps', async () => {
    const tablet = await enrol('Old tablet');
    await pool.query("UPDATE nodes SET name = 'Tablet', dns_name = 'camera.a.neronet' WHERE id = $1", [tablet.id]);
    const node = await enrol('Front door');
    assert.strictEqual((await rename(node.id, 'Camera')).status, 409);
    assert.strictEqual((await enrol('camera')).name, 'camera 2');
  });

  it('tells apart the devices created in the console too', async () => {
    const create = (path) => request(app).post(path).set(auth('adminA')).send({ name: 'Studio' });
    assert.strictEqual((await create('/api/nodes')).body.node.name, 'Studio');
    assert.strictEqual((await create('/api/nodes')).body.node.name, 'Studio 2');
    assert.strictEqual((await enrol('studio')).name, 'studio 3');
  });

  it('accepts a name of symbols only where asked, and never one nobody sees', () => {
    assert.strictEqual(parseDeviceName('***', { symbolsOnly: true }), '***');
    for (const name of ['\ufe0f', ' \ufe0f ', '\u3164', '\u2800']) {
      assert.strictEqual(parseDeviceName(name, { symbolsOnly: true }), null);
    }
  });

  it('never cuts an emoji in half', async () => {
    const long = `${'y'.repeat(60)}\u{1f5a8}zz`;
    await enrol(long);
    assert.strictEqual((await enrol(long)).name, `${'y'.repeat(60)} 2`);
  });

  it('numbers the longest names too', async () => {
    const long = 'x'.repeat(64);
    const names = [];
    for (let i = 0; i < 3; i++) names.push((await enrol(long)).name);
    assert.deepStrictEqual(names, [long, `${'x'.repeat(61)} 2`, `${'x'.repeat(61)} 3`]);
  });

  it('gives a name to one of two devices that ask for it at once', async () => {
    const [a, b] = [await enrol('Twin A'), await enrol('Twin B')];
    for (let i = 0; i < 12; i++) {
      const both = await Promise.all([rename(a.id, `Same ${i}`), rename(b.id, `Same ${i}`)]);
      assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 409]);
    }
  });

  it('does not let a plain member rename a device that is not theirs', async () => {
    const node = await enrol('Safe');
    assert.strictEqual((await rename(node.id, 'Mine', 'memberA')).status, 404);
  });

  it('accepts accents and other scripts', () => {
    assert.strictEqual(parseDeviceName('Caffè di Zoë'), 'Caffè di Zoë');
    assert.strictEqual(parseDeviceName('東京'), '東京');
  });
});
