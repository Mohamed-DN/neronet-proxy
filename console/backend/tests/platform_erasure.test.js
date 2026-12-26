// "Everything" is everything: ADR 0081.
const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { createApp } = require('../server');
const { initValkey, closeValkey, blacklistToken, isTokenBlacklisted } = require('../db/valkey');
const config = require('../config/env');
const NukeEngine = require('../modules/nuke/NukeEngine');
const { KEPT, ERASED, ERASED_LAST } = require('../modules/nuke/platformTables');
const { bootstrapPostgresAdmin } = require('../db/seed');
const { settleAuditWrites } = require('../utils/audit');

describe('The erasure of the platform', () => {
  let db;
  let pool;
  beforeEach(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
  });
  afterEach(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });
  after(() => closeValkey());

  const tables = async () =>
    (
      await pool.query(
        "SELECT relname FROM pg_class WHERE relkind IN ('r', 'p') AND relnamespace = 'public'::regnamespace ORDER BY 1"
      )
    ).rows.map((row) => row.relname);
  const filled = async () => {
    const rows = {};
    for (const table of await tables()) {
      const count = (await pool.query(`SELECT count(*)::int AS n FROM "${table}"`)).rows[0].n;
      if (count > 0) rows[table] = count;
    }
    return rows;
  };
  /** What a new server holds before its first account, and nothing of what was there. */
  const asNew = async () => {
    const { _migrations: version, server_alive: alive, server_disk: disk, ...rest } = await filled();
    assert.ok(version > 100 && (alive ?? 1) === 1 && (disk ?? 1) === 1);
    assert.deepStrictEqual(rest, {
      compartments: 1,
      mesh_epochs: 3,
      organization_modules: 3,
      organizations: 1,
      privacy_settings: 1
    });
    const { rows } = await pool.query('SELECT id, name FROM organizations');
    assert.deepStrictEqual(rows, [{ id: 'org-default', name: 'Default Organization' }]);
  };
  const live = async () => {
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ('org-x', 'Studio of somebody', 'studio-x')");
    await pool.query("UPDATE organizations SET name = 'Home of somebody' WHERE id = 'org-default'");
    await pool.query("INSERT INTO acl_rules (id, organization_id, description) VALUES ('r', 'org-x', 'to the diary')");
    await pool.query(
      `INSERT INTO invitations (id, organization_id, token_hash, code_hash, role, email)
       VALUES ('i', 'org-x', repeat('a', 64), repeat('b', 64), 'admin', 'someone@example.com')`
    );
  };

  it('knows every table of the schema, and is told by whoever adds one', async () => {
    const known = [...KEPT, ...ERASED, ...ERASED_LAST];
    assert.deepStrictEqual([...known].sort(), [...new Set(known)].sort(), 'none is there twice');
    assert.deepStrictEqual(
      await tables(),
      [...known].sort(),
      'say in modules/nuke/platformTables.js what happens to it'
    );
  });

  it('leaves what a new server has', async () => {
    const seeds = async () => {
      const rows = {};
      for (const table of ['organizations', 'organization_modules', 'compartments', 'privacy_settings']) {
        const { rows: all } = await pool.query(`SELECT * FROM ${table} ORDER BY 1, 2`);
        rows[table] = all.map(({ created_at, updated_at, ...rest }) => rest);
      }
      return rows;
    };
    const fresh = await seeds();
    await live();
    assert.strictEqual((await NukeEngine.executeOwnerGlobalCascadingWipe()).success, true);
    await asNew();
    assert.deepStrictEqual(await seeds(), fresh);
  });

  it('clears the caches after its commit too: devices went on reporting', async () => {
    await initValkey().client.ping();
    const realQuery = pool.query.bind(pool);
    pool.query = async (text, ...rest) => {
      const result = await realQuery(text, ...rest);
      if (/UPDATE warrant_canaries/.test(text)) await blacklistToken('of-a-device');
      return result;
    };
    try {
      assert.strictEqual((await NukeEngine.executeOwnerGlobalCascadingWipe()).caches_cleared, true);
    } finally {
      pool.query = realQuery;
    }
    assert.strictEqual(await isTokenBlacklisted('of-a-device'), false);
  });

  it('leaves no name behind while others write', async () => {
    await live();
    let on = true;
    let written = 0;
    const writers = [1, 2, 3, 4].map(async (n) => {
      while (on) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const [first, second] = n % 2 ? ['system_metrics', 'server_stops'] : ['server_stops', 'system_metrics'];
          await client.query(`LOCK TABLE ${first} IN ROW EXCLUSIVE MODE`);
          await client.query(`LOCK TABLE ${second} IN ROW EXCLUSIVE MODE`);
          await client.query('COMMIT');
          written++;
        } catch {
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      }
    });
    try {
      assert.strictEqual((await NukeEngine.executeOwnerGlobalCascadingWipe()).success, true);
    } finally {
      on = false;
      await Promise.all(writers);
    }
    assert.ok(written > 0);
    await asNew();
  });

  it('leaves a table of another program alone, and empties ours all the same', async () => {
    await live();
    await pool.query(
      'CREATE TABLE of_another_program (org VARCHAR(64) REFERENCES organizations(id) ON DELETE SET NULL)'
    );
    await pool.query("INSERT INTO of_another_program VALUES ('org-x')");
    assert.strictEqual((await NukeEngine.executeOwnerGlobalCascadingWipe()).success, true);
    assert.deepStrictEqual((await pool.query('SELECT org FROM of_another_program')).rows, [{ org: null }]);
    await pool.query('DROP TABLE of_another_program');
    await asNew();
  });

  it('tries again when somebody was in the way', async () => {
    await live();
    const reader = await pool.connect();
    try {
      await reader.query('BEGIN');
      await reader.query('SELECT 1 FROM warrant_canaries');
      const erasure = NukeEngine.executeOwnerGlobalCascadingWipe();
      await new Promise((resolve) => setTimeout(resolve, 5500));
      await reader.query('ROLLBACK');
      assert.strictEqual((await erasure).success, true);
    } finally {
      reader.release();
    }
    await asNew();
  });

  it('leaves a server that can be used again', async () => {
    await live();
    const app = createApp();
    const { rows: before } = await pool.query("SELECT epoch::int AS epoch FROM mesh_epochs WHERE name = 'netmap'");
    await NukeEngine.executeOwnerGlobalCascadingWipe();
    const first = { username: config.ADMIN_USERNAME, password: config.ADMIN_PASSWORD };
    // What the server does when it starts.
    assert.strictEqual(await bootstrapPostgresAdmin(pool), true);
    assert.ok([200, 202].includes((await request(app).post('/api/auth/login').send(first)).status));
    const node = await register(app, {
      public_key_hex: nodeKey(),
      role: 'CLIENT_ORIGIN',
      endpoints: [],
      capability: { enabled: false }
    });
    assert.ok(node.body.assigned_node_id, JSON.stringify(node.body));
    const { rows: after } = await pool.query("SELECT epoch::int AS epoch FROM mesh_epochs WHERE name = 'netmap'");
    assert.ok(after[0].epoch >= before[0].epoch);
  });
});
