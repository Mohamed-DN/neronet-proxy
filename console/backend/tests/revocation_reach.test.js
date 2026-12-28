// Which devices are told that a key was revoked: all that could have it as a peer, and no other.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { createApp } = require('../server');
const { closeValkey } = require('../db/valkey');
const { setupTestDatabase } = require('./helpers/db');
const { seedHiddenTier, NODES, ORG_A, HIDDEN_COMPARTMENT, LAB_COMPARTMENT } = require('./helpers/hiddenTier');
const RevocationEngine = require('../services/RevocationEngine');
const { buildNetmap } = require('../services/NetmapService');

const OTHER_GROUP = 'cmp-sec-other';
const KEY = { v1: '1', v2: '2', h1: '3', b1: '4', h2: '5', k1: '6', lab: '7', gate: '8' };

describe('Who is told of a revoked key', () => {
  let db;
  const nodes = Object.fromEntries(Object.entries(NODES).map(([name, n]) => [name, n.id]));
  Object.assign(nodes, { h2: 'node-sec-h2', k1: 'node-sec-k1', lab: 'node-sec-lab', gate: 'node-sec-gate' });
  const query = (text, params) => db.pool.query(text, params);

  /** The names of the devices that are told of the key of `name` now. */
  const toldOf = async (name) => {
    const told = [];
    for (const [who, id] of Object.entries(nodes)) {
      const { rows } = await query('SELECT id, organization_id FROM nodes WHERE id = $1', [id]);
      const node = rows[0] || { id, organization_id: ORG_A };
      if ((await RevocationEngine.activeRevocations(node)).includes(KEY[name].repeat(64))) told.push(who);
    }
    return told.sort();
  };
  const revoke = (name) => RevocationEngine.revokeNodeKeys(nodes[name], { reason: 'test' });
  const move = (name, group) => query('UPDATE nodes SET compartment_id = $2 WHERE id = $1', [nodes[name], group]);
  const longAgo = () => query("UPDATE knew_before SET until = NOW() - INTERVAL '2 days'");
  const link = (src, dst) =>
    query(
      `INSERT INTO compartment_peerings (id, organization_id, src_compartment_id, dst_compartment_id, policy)
       VALUES ('peer-reach', $1, $2, $3, 'allow')`,
      [ORG_A, src, dst]
    );

  before(async () => {
    db = await setupTestDatabase();
  });
  after(async () => {
    closeValkey();
    if (db) await db.cleanup();
  });

  beforeEach(async () => {
    await query('DELETE FROM revoked_keys');
    await query('DELETE FROM compartment_peerings');
    await query('DELETE FROM nodes');
    await query('DELETE FROM compartments WHERE id = $1', [OTHER_GROUP]);
    await seedHiddenTier(db.pool);
    await query('UPDATE compartments SET is_hidden = (id = $1)', [HIDDEN_COMPARTMENT]);
    await query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, 'Other', 'other', '100.64.98.0/24', TRUE)`,
      [OTHER_GROUP, ORG_A]
    );
    for (const [name, group, gateway] of [
      ['h2', HIDDEN_COMPARTMENT, null],
      ['k1', OTHER_GROUP, null],
      ['lab', LAB_COMPARTMENT, null],
      ['gate', null, '198.51.100.7:51820']
    ]) {
      await query(
        `INSERT INTO nodes (id, user_id, organization_id, compartment_id, name, public_key, overlay_ipv4, overlay_ipv6,
                            role, is_healthy, profile_gateway_endpoint)
         VALUES ($1, 'usr-sec-owner', $2, $3, $1, $4, $5, $7, 'CLIENT_ORIGIN', TRUE, $6)`,
        [
          nodes[name],
          ORG_A,
          group,
          KEY[name].repeat(64),
          `100.64.77.2${KEY[name]}`,
          gateway,
          `fd7a:115c:a1e0::78:${KEY[name]}`
        ]
      );
    }
    for (const name of ['v1', 'v2', 'h1', 'b1'])
      await query('UPDATE nodes SET public_key = $2 WHERE id = $1', [nodes[name], KEY[name].repeat(64)]);
    await query('DELETE FROM knew_before');
  });

  const ALL_OF_A = ['gate', 'h1', 'h2', 'k1', 'lab', 'v1', 'v2'];

  it('tells the whole organisation of an ordinary device, and no other organisation', async () => {
    await revoke('v1');
    assert.deepEqual(await toldOf('v1'), ALL_OF_A);
    await revoke('b1');
    assert.deepEqual(await toldOf('b1'), ['b1']);
  });

  it('tells of a device in a hidden group only what could reach it, also when the device is gone', async () => {
    await revoke('h1');
    await query('DELETE FROM nodes WHERE id = $1', [nodes.h1]);
    assert.deepEqual(await toldOf('h1'), ['gate', 'h1', 'h2']);
  });

  it('tells the groups that are linked with the hidden one, whatever the link says', async () => {
    await link(LAB_COMPARTMENT, HIDDEN_COMPARTMENT);
    await query("UPDATE compartment_peerings SET policy = 'deny'");
    await revoke('h1');
    assert.deepEqual(await toldOf('h1'), ['gate', 'h1', 'h2', 'lab']);
  });

  it('tells both ends of an exit, and everybody of a hidden gateway', async () => {
    await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [nodes.h1, nodes.v2]);
    await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [nodes.v1, nodes.h2]);
    await revoke('h1');
    await revoke('h2');
    assert.deepEqual(await toldOf('h1'), ['gate', 'h1', 'h2', 'v2']);
    assert.deepEqual(await toldOf('h2'), ['gate', 'h1', 'h2', 'v1']);
    await query("UPDATE nodes SET profile_gateway_endpoint = '198.51.100.8:51820' WHERE id = $1", [nodes.k1]);
    await revoke('k1');
    assert.deepEqual(await toldOf('k1'), ALL_OF_A);
  });

  it('tells those as well that could reach it until a moment ago', async () => {
    const cases = {
      'it came from a group that all see': [() => move('v1', HIDDEN_COMPARTMENT), 'v1', ALL_OF_A],
      'it came from another hidden group': [() => move('k1', HIDDEN_COMPARTMENT), 'k1', ['gate', 'h1', 'h2', 'k1']],
      'the other one left': [() => move('h2', null), 'h1', ['gate', 'h1', 'h2']],
      'its group was hidden': [
        () => query('UPDATE compartments SET is_hidden = TRUE WHERE id = $1', [LAB_COMPARTMENT]),
        'lab',
        ALL_OF_A
      ],
      'the link was taken away': [
        async () => {
          await link(HIDDEN_COMPARTMENT, LAB_COMPARTMENT);
          await query('DELETE FROM compartment_peerings');
        },
        'h1',
        ['gate', 'h1', 'h2', 'lab']
      ],
      'its exit was changed': [
        async () => {
          await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [nodes.h1, nodes.v2]);
          await query('UPDATE nodes SET exit_node_id = NULL WHERE id = $1', [nodes.h1]);
        },
        'h1',
        ['gate', 'h1', 'h2', 'v2']
      ],
      'the gateway is one no more': [
        () => query('UPDATE nodes SET profile_gateway_endpoint = NULL WHERE id = $1', [nodes.gate]),
        'h1',
        ['gate', 'h1', 'h2']
      ]
    };
    for (const [what, [change, name, expected]] of Object.entries(cases)) {
      await change();
      await revoke(name);
      assert.deepEqual(await toldOf(name), expected, what);
      await query('DELETE FROM revoked_keys');
      await query('UPDATE compartments SET is_hidden = FALSE WHERE id = $1', [LAB_COMPARTMENT]);
      await query('UPDATE nodes SET compartment_id = NULL WHERE id = ANY($1)', [[nodes.v1]]);
      await move('h2', HIDDEN_COMPARTMENT);
      await move('k1', OTHER_GROUP);
      await query('DELETE FROM knew_before');
    }
  });

  it('forgets after the time a revocation is told', async () => {
    await move('v1', HIDDEN_COMPARTMENT);
    await longAgo();
    await revoke('v1');
    assert.deepEqual(await toldOf('v1'), ['gate', 'h1', 'h2', 'v1']);
  });

  it('keeps telling whoever was told when a key is revoked once more', async () => {
    await revoke('v1');
    await move('v1', HIDDEN_COMPARTMENT);
    await longAgo();
    await revoke('v1');
    assert.deepEqual(await toldOf('v1'), ALL_OF_A);
    await query("UPDATE revoked_keys SET expires_at = NOW() - INTERVAL '1 minute'");
    await revoke('v1');
    assert.deepEqual(await toldOf('v1'), ['gate', 'h1', 'h2', 'v1']);
  });

  it('keeps telling the old hidden group when the key is revoked again in another one', async () => {
    await revoke('h1');
    await move('h1', OTHER_GROUP);
    await longAgo();
    await revoke('h1');
    assert.deepEqual(await toldOf('h1'), ['gate', 'h1', 'h2', 'k1']);
  });

  it('answers a heartbeat with the keys that are for this device', async () => {
    const app = createApp();
    await revoke('h1');
    const heard = async (name) => {
      const res = await request(app).post('/v4/control/heartbeat').send({ node_id: nodes[name] });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body.revoked_keys.includes(KEY.h1.repeat(64));
    };
    assert.deepEqual([await heard('h2'), await heard('v1'), await heard('b1')], [true, false, false]);
  });

  it('tells every device of a key that was revoked before this was written down', async () => {
    await query(
      `INSERT INTO revoked_keys (public_key_hex, node_id, reason, expires_at)
       VALUES ($1, 'gone', 'test', NOW() + INTERVAL '1 hour')`,
      [KEY.h1.repeat(64)]
    );
    assert.deepEqual(await toldOf('h1'), [...ALL_OF_A, 'b1'].sort());
  });

  it('writes the same into the network map', async () => {
    await revoke('h1');
    await query('DELETE FROM nodes WHERE id = $1', [nodes.h1]);
    const listed = async (name) => (await buildNetmap(nodes[name])).revoked_keys.includes(KEY.h1.repeat(64));
    assert.equal(await listed('h2'), true);
    for (const name of ['v1', 'k1', 'b1']) assert.equal(await listed(name), false, name);
  });

  it('lets devices, groups and their organisation be deleted together', async () => {
    await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [nodes.h1, nodes.h2]);
    await query('DELETE FROM nodes WHERE id = ANY($1)', [[nodes.h1, nodes.h2]]);
    await query('UPDATE nodes SET exit_node_id = $2 WHERE id = $1', [nodes.k1, nodes.lab]);
    await query('DELETE FROM compartments WHERE id = $1', [OTHER_GROUP]);
    assert.equal(
      (await query('SELECT compartment_id FROM nodes WHERE id = $1', [nodes.k1])).rows[0].compartment_id,
      null
    );
  });
});
