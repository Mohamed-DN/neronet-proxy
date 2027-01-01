// The owner's signed list of devices names all of them (ADR 0047), so a session is told of it as its sight has the
// devices (ADR 0098), and only the command on the server writes the whole of it.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { seedHiddenTier, tokenFor, USERS, NODES, ORG_A, HIDDEN_COMPARTMENT } = require('./helpers/hiddenTier');
const { createApp } = require('../server');
const { openTo, EVERYTHING } = require('../services/HiddenGroups');
const SignedDeviceList = require('../services/SignedDeviceList');
const { settleAuditWrites } = require('../utils/audit');
const { run } = require('../scripts/device-list');

const PATH = `/api/organizations/${ORG_A}/device-list`;
const CHECKS = [SignedDeviceList.CAPABILITY];
const KNOWS_ALL = [...CHECKS, 'signed-pages-v1', 'signed-home-addresses-v2'];

describe('The signed device list and hidden groups', () => {
  let db;
  let app;
  let dir;
  let serial = 0;
  const token = {};
  const query = (text, params) => db.pool.query(text, params);
  const call = (who, method, body) =>
    request(app)[method](PATH).set('Authorization', `Bearer ${token[who]}`).send(body);
  const get = async (who) => (await call(who, 'get').expect(200)).body;
  const addNode = (id, group, digit, capabilities = []) =>
    query(
      `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6, role,
                          is_healthy, node_capabilities)
       VALUES ($1, $2, $3, $4, $1, $5, $6, $7, 'CLIENT_ORIGIN', TRUE, $8)`,
      [
        id,
        USERS.owner.id,
        ORG_A,
        group,
        digit.repeat(64),
        `100.64.77.3${digit}`,
        `fd7a:115c:a1e0::79:${digit}`,
        capabilities
      ]
    );
  const bundleOf = (devices) =>
    JSON.stringify({
      context: 'neronet/membership/v1',
      payload: Buffer.from(JSON.stringify({ organization: ORG_A, serial: ++serial, devices })).toString('base64'),
      signatures: [{ alg: 'ed25519', key_id: 'owner-key', sig: 'AA==' }]
    });
  const upload = async (who, devices) =>
    (await call(who, 'put', { bundle: bundleOf(devices.map(({ held, ...d }) => d)) }).expect(200)).body;
  const whole = () => SignedDeviceList.exportFor(ORG_A, EVERYTHING);

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-list-'));
    await query('DELETE FROM nodes');
    await seedHiddenTier(db.pool);
    token.holder = await tokenFor(USERS.rootOwner);
    token.nothing = await tokenFor(USERS.rootAdmin);
    token.plain = await tokenFor(USERS.admin);
    await query('DELETE FROM hidden_openings');
    const { rows } = await query('SELECT hidden_place FROM users WHERE id = $1', [USERS.owner.id]);
    await openTo(db.pool, HIDDEN_COMPARTMENT, rows[0].hidden_place);
    await query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [NODES.v1.id, KNOWS_ALL]);
    // A hidden device that checks the list and does not know yet what a home address is.
    await query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [NODES.h1.id, CHECKS]);
    await query(
      `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port, lan_host, lan_port, home_address)
       VALUES ('svc-list', $1, $2, 'Files', 'files_smb', 'TCP', 4450, '192.168.7.9', 445, TRUE)`,
      [ORG_A, NODES.v1.id]
    );
  });
  after(async () => {
    await settleAuditWrites();
    if (dir) fs.rmSync(dir, { recursive: true });
    if (db) await db.cleanup();
  });

  const ids = (list) => list.devices.map((d) => d.node_id).sort();
  const quiet = (list, what) => {
    const text = JSON.stringify(list);
    for (const word of [NODES.h1.id, NODES.h1.vip, 'node-list-hidden', '3'.repeat(64)])
      assert.ok(!text.includes(word), `${what}: ${word}`);
  };

  it('gives each session the devices that it sees, and the server all of them', async () => {
    const visible = [NODES.v1.id, NODES.v2.id];
    assert.deepEqual(ids(await get('plain')), visible);
    assert.deepEqual(ids(await get('nothing')), visible);
    assert.deepEqual(ids(await get('holder')), [NODES.h1.id, ...visible]);
    assert.deepEqual(ids(await whole()), [NODES.h1.id, ...visible]);
    quiet(await get('plain'), 'without a list');
  });

  it('names the devices that check it and those to update only to who sees them', async () => {
    const told = ({ checked_by, home_addresses_wait_for }) => [checked_by, home_addresses_wait_for];
    const homes = (list) => list.devices.find((d) => d.node_id === NODES.v1.id).homes;
    const plain = await get('plain');
    assert.deepEqual(told(plain), [[NODES.v1.id], []]);
    assert.deepEqual(homes(plain), [{ at: '192.168.7.9:445', port: 4450 }]);
    for (const list of [await get('holder'), await whole()]) {
      assert.deepEqual(told(list), [[NODES.h1.id, NODES.v1.id], [NODES.h1.id]]);
      assert.equal(homes(list), undefined);
    }
  });

  it('does not show the list that is there to a session, and says the same as when it hides nothing', async () => {
    await upload('holder', (await whole()).devices);
    const complete = await get('plain');
    assert.deepEqual([complete.bundle, complete.signed_by], ['', ['owner-key']]);
    assert.equal((await get('holder')).bundle, '', 'no session gets it, or the difference would tell');
    assert.notEqual((await whole()).bundle, '');
    quiet(complete, 'with the whole list');
    assert.deepEqual(complete.waiting, { new: [], changed: [], removed: [] });
    assert.deepEqual((await get('holder')).waiting, complete.waiting);

    await upload('plain', complete.devices);
    const own = await get('plain');
    for (const list of [complete, own, await get('nothing')])
      for (const key of ['serial', 'uploaded_at']) delete list[key];
    assert.deepEqual(own, complete);
    assert.deepEqual((await get('holder')).waiting.new, [NODES.h1.id]);
  });

  it('tells of a device that went only who could see it', async () => {
    await addNode('node-list-hidden', HIDDEN_COMPARTMENT, '5');
    await addNode('node-list-shown', null, '6');
    await upload('holder', (await whole()).devices);
    const removed = async (who) => (await get(who)).waiting.removed;
    assert.deepEqual(await removed('plain'), []);
    await query("DELETE FROM nodes WHERE id IN ('node-list-hidden', 'node-list-shown')");
    assert.deepEqual(await removed('plain'), ['node-list-shown']);
    assert.deepEqual(await removed('nothing'), ['node-list-shown']);
    assert.deepEqual((await removed('holder')).sort(), ['node-list-hidden', 'node-list-shown']);
    assert.deepEqual((await whole()).waiting.removed.sort(), ['node-list-hidden', 'node-list-shown']);
    quiet(await get('plain'), 'after both went');
  });

  it('says nothing of what is hidden in the answer to a list, nor in the log', async () => {
    const devices = (await get('plain')).devices;
    const said = await upload('plain', devices);
    assert.deepEqual(Object.keys(said).sort(), ['devices', 'serial', 'uploaded_at']);
    assert.equal(said.devices, devices.length);
    await settleAuditWrites();
    const { rows } = await query("SELECT DISTINCT message FROM audit_events WHERE event_type = 'DEVICE_LIST_UPLOADED'");
    for (const { message } of rows) assert.match(message, /^Signed device list \d+$/);
  });

  it('says to a session which devices to update before a home address is signed again, as it sees them', async () => {
    const waits = async (sight) => (await SignedDeviceList.homesOnList(ORG_A, sight)).waits;
    assert.deepEqual(await waits(), []);
    assert.deepEqual(await waits(EVERYTHING), [NODES.h1.id]);
  });

  describe('scripts/device-list.js', () => {
    const output = async (...args) => {
      let text = '';
      const said = [];
      const stdout = { write: (part, done) => ((text += part), done()) };
      await run(args, { stdout, say: (line) => said.push(line) });
      return { text, said: said.join('\n') };
    };

    it('writes the whole list, with the one that is there, into a new file for its user alone', async () => {
      const file = path.join(dir, 'devices.json');
      const { text, said } = await output('--organization', ORG_A, '--out', file);
      assert.equal(text, '');
      assert.equal(said, `3 devices written to ${file}.`);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepEqual(list, JSON.parse(JSON.stringify(await whole())));
      assert.ok(ids(list).includes(NODES.h1.id) && list.bundle.includes('neronet/membership/v1'));
      await assert.rejects(output('--organization', ORG_A, '--out', file), /is there already/);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), list);
    });

    it('writes to the standard output without a file, and refuses what it does not know', async () => {
      assert.deepEqual(ids(JSON.parse((await output('--organization', ORG_A)).text)), ids(await whole()));
      await assert.rejects(output('--organization', 'org-nowhere'), /there is no organisation org-nowhere/);
      await assert.rejects(output('--sight', 'root'), /usage: /);
      await assert.rejects(output('--out', ''), /--out is empty/);
    });
  });
});
