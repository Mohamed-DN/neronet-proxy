const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const { setupTestDatabase } = require('./helpers/db');

const MIGRATIONS_DIR = path.resolve(__dirname, '../db/migrations');

describe('PostgreSQL Schema & Migration Verification', () => {
  let dbHelper;

  before(async () => {
    dbHelper = await setupTestDatabase();
  });

  after(async () => {
    if (dbHelper) await dbHelper.cleanup();
  });

  it('writes no list of varchars in a view, which a restored backup would write in another way', async () => {
    // role IN ('owner', 'admin') comes back with each word cast by itself, and the comparison of a backup then differs.
    const { rows } = await dbHelper.pool.query(
      `SELECT r.relname FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = 'public' AND r.relkind IN ('v', 'm')
          AND pg_get_viewdef(r.oid, true) ~ '''::character varying(::text)?[],]'`
    );
    assert.deepStrictEqual(rows, []);
  });

  it('records every migration file as applied in _migrations', async () => {
    const pool = dbHelper.pool;
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    const res = await pool.query('SELECT name FROM _migrations ORDER BY name');
    const applied = new Set(res.rows.map((r) => r.name));

    for (const file of files) {
      assert.ok(applied.has(file), `Migration ${file} is not recorded in _migrations`);
    }
    assert.strictEqual(applied.size >= 19, true, 'At least 19 migrations must be applied');
  });

  it('applies what a server passed over because it took later ones first', async () => {
    const { runPostgresMigrations } = require('../db/migrator');
    const url = new URL(process.env.DATABASE_URL);
    const name = `${url.pathname.slice(1)}_order`;
    await dbHelper.pool.query(`CREATE DATABASE "${name}"`);
    url.pathname = `/${name}`;
    const pool = new Pool({ connectionString: url.toString(), max: 2 });
    try {
      // The home server went from 097 to 105 before 098 and 099 were there.
      const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'));
      const later = files.filter((f) => ['098', '099'].includes(f.slice(0, 3)) || f.slice(0, 3) > '105');
      assert.ok(later.length >= 3);
      await pool.query(`CREATE TABLE _migrations (id SERIAL PRIMARY KEY, name VARCHAR(255) UNIQUE NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await pool.query('INSERT INTO _migrations (name) SELECT UNNEST($1::text[])', [later]);
      await runPostgresMigrations(pool);
      const columns = async () =>
        (
          await pool.query(
            `SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'services'
              AND column_name IN ('lan_network', 'dns_label', 'mesh_address') ORDER BY 1`
          )
        ).rows.map((r) => r.c);
      assert.deepStrictEqual(await columns(), []);
      // What is there already is kept, and gets a name and an address.
      await pool.query(`INSERT INTO organizations (id, name, slug) VALUES ('org-order', 'Order', 'order')`);
      await pool.query(`INSERT INTO users (id, username, email, password_hash)
        VALUES ('usr-order', 'order', 'order@test.local', 'x')`);
      await pool.query(`INSERT INTO nodes (id, user_id, name, public_key, overlay_ipv4, overlay_ipv6, organization_id)
        VALUES ('node-order', 'usr-order', 'nas', 'x', '100.64.77.1', 'fd7a:115c:a1e0::4d01', 'org-order')`);
      await pool.query(`INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port)
        VALUES ('svc-order', 'org-order', 'node-order', 'Photos', 'web', 'TCP', 2342)`);
      await pool.query('DELETE FROM _migrations WHERE name = ANY($1)', [later]);
      await runPostgresMigrations(pool);
      assert.deepStrictEqual(await columns(), ['dns_label', 'lan_network', 'mesh_address']);
      const { rows } = await pool.query('SELECT dns_label, HOST(mesh_address) AS at FROM services');
      assert.deepStrictEqual(rows, [{ dns_label: 'photos', at: '100.127.0.1' }]);
    } finally {
      await pool.end();
      await dbHelper.pool.query(`DROP DATABASE "${name}"`);
    }
  });

  it('declares the expected production schema tables', async () => {
    const pool = dbHelper.pool;
    const res = await pool.query(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `);
    const tables = new Set(res.rows.map((r) => r.table_name));

    const expectedTables = [
      '_migrations',
      'organizations',
      'memberships',
      'organization_modules',
      'compartments',
      'compartment_peerings',
      'users',
      'nodes',
      'audit_events',
      'system_metrics',
      'refresh_tokens',
      'dead_man_switch',
      'peering_agreements',
      'cloud_pcs',
      'custom_domains',
      'warrant_canaries',
      'acl_rules',
      'mesh_epochs',
      'network_routes',
      'revoked_keys',
      'preauth_keys',
      'node_credentials'
    ];

    for (const t of expectedTables) {
      assert.ok(tables.has(t), `Expected table '${t}' is missing from schema`);
    }

    // Dead tables from WP-006 / Migration 014 must NOT exist
    const deadTables = ['app_bundles', 'app_share_links', 'nerodrop_sessions'];
    for (const dt of deadTables) {
      assert.ok(!tables.has(dt), `Dead table '${dt}' should have been dropped by migration 014`);
    }
  });

  it('carries correct column types and no obsolete tier columns', async () => {
    const pool = dbHelper.pool;
    const userColsRes = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
    `);
    const userCols = new Set(userColsRes.rows.map((r) => r.column_name));

    assert.ok(userCols.has('id'), 'users.id missing');
    assert.ok(userCols.has('username'), 'users.username missing');
    assert.ok(userCols.has('email'), 'users.email missing');
    assert.ok(userCols.has('password_hash'), 'users.password_hash missing');
    assert.ok(userCols.has('role'), 'users.role missing');
    assert.ok(userCols.has('totp_secret'), 'users.totp_secret missing');
    assert.ok(userCols.has('totp_enabled'), 'users.totp_enabled missing');
    assert.ok(userCols.has('totp_recovery_codes'), 'users.totp_recovery_codes missing');
    assert.ok(userCols.has('organization_id'), 'users.organization_id missing');

    // Migration 011 removed tier columns
    assert.ok(!userCols.has('tier'), 'users.tier must be absent');
    assert.ok(!userCols.has('bandwidth_quota_gb'), 'users.bandwidth_quota_gb must be absent');
    assert.ok(!userCols.has('bandwidth_used_bytes'), 'users.bandwidth_used_bytes must be absent');
    assert.ok(!userCols.has('max_nodes'), 'users.max_nodes must be absent');

    const nodeColsRes = await pool.query(`
      SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'nodes'
    `);
    const nodeCols = new Map(nodeColsRes.rows.map((r) => [r.column_name, r.data_type]));

    assert.ok(nodeCols.has('organization_id'), 'nodes.organization_id missing');
    assert.ok(nodeCols.has('latitude'), 'nodes.latitude missing');
    assert.ok(nodeCols.has('longitude'), 'nodes.longitude missing');
    assert.strictEqual(nodeCols.get('onion_routing_enabled'), 'boolean');
    assert.strictEqual(nodeCols.get('kill_switch_enabled'), 'boolean');
    assert.strictEqual(nodeCols.get('endpoints'), 'jsonb');
    assert.strictEqual(nodeCols.get('posture_checks'), 'jsonb');

    // PostGIS location column dropped in migration 004
    assert.ok(!nodeCols.has('location'), 'nodes.location (PostGIS) must be absent');
  });
});
