const { Pool } = require('pg');
const { runPostgresMigrations } = require('../../db/migrator');
const { seedPostgresDatabase } = require('../../db/seed');
const { getPgPool, closeDatabase, setUsePostgres } = require('../../db/index');
const logger = require('../../utils/logger');
const { unknownValkeyKeys } = require('../../db/valkey');
const { settleAuditWrites } = require('../../utils/audit');
const { getDistributedLeaderService } = require('../../services/DistributedLeaderService');

const config = require('../../config/env');

// Profiles refuse to be built without a real server key and endpoint (D21). Give every
// test database well-formed ones; tests of the missing-key path clear it themselves.
if (!config.SERVER_PUBKEY) {
  config.SERVER_PUBKEY = Buffer.alloc(32, 7).toString('base64');
}
if (!config.SERVER_ENDPOINT) {
  config.SERVER_ENDPOINT = 'vpn.example.com:51820';
}

// Branches with different migrations can test on one server, each with a template of its own.
const TEMPLATE_DB_NAME = process.env.NERONET_TEST_TEMPLATE || 'neronet_test_template';
const ADVISORY_LOCK_ID = 7429148;

// Preserve the initial base database connection URL so that multiple setupTestDatabase calls
// within the same process (e.g. freshDb in vip_allocation.test.js) do not attempt to use
// an ephemeral database name that has already been dropped.
let INITIAL_BASE_DB_URL = null;

function getBaseDatabaseUrl() {
  if (!INITIAL_BASE_DB_URL) {
    INITIAL_BASE_DB_URL =
      process.env.TEST_MAINTENANCE_DATABASE_URL ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_URL ||
      'postgresql://neronet:neronet_dev_password@127.0.0.1:5432/neronet_test';
  }
  return INITIAL_BASE_DB_URL;
}

/**
 * Nobody may be connected to a template that is copied. Our own pool says that it has ended before the server has closed
 * its connections, and a connection that is ended from outside then fails the test file: so wait first, and end only
 * what stays.
 */
async function leaveTemplate(db) {
  const others = 'FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()';
  for (let tries = 0; tries < 100; tries++) {
    const { rowCount } = await db.query(`SELECT 1 ${others}`, [TEMPLATE_DB_NAME]);
    if (rowCount === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await db.query(`SELECT pg_terminate_backend(pid) ${others}`, [TEMPLATE_DB_NAME]);
}

/**
 * Ensure the master template database exists with all migrations and seed data.
 * Protected by a PostgreSQL session-level advisory lock to prevent races when
 * multiple test workers initialize concurrently.
 */
async function ensureTemplateDatabase(baseDbUrl) {
  const parsed = new URL(baseDbUrl);
  // Connect to the base maintenance database
  const maintenancePool = new Pool({
    connectionString: baseDbUrl,
    max: 2,
    connectionTimeoutMillis: 10000
  });

  const client = await maintenancePool.connect();
  try {
    // Acquire exclusive advisory lock
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_ID]);

    // Check if template database already exists
    const checkRes = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [TEMPLATE_DB_NAME]);

    if (checkRes.rowCount === 0) {
      logger.info(`Creating master template database: ${TEMPLATE_DB_NAME}...`);
      await client.query(`CREATE DATABASE "${TEMPLATE_DB_NAME}"`);

      // Connect to template database to run migrations and seeds
      const tplUrl = new URL(baseDbUrl);
      tplUrl.pathname = `/${TEMPLATE_DB_NAME}`;

      const tplPool = new Pool({
        connectionString: tplUrl.toString(),
        max: 5,
        connectionTimeoutMillis: 10000
      });

      try {
        await runPostgresMigrations(tplPool);
        await seedPostgresDatabase(tplPool);
      } finally {
        await tplPool.end();
      }

      await leaveTemplate(client);
      logger.info(`Master template database ${TEMPLATE_DB_NAME} ready.`);
    }

    // Release advisory lock
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]);
  } finally {
    client.release();
    await maintenancePool.end();
  }
}

/**
 * Creates an isolated database for the current test file cloned from the template.
 * Updates environment variables and reconfigures the shared pg pool.
 *
 * @returns {Promise<{ pool: Pool, dbName: string, cleanup: Function }>}
 */
async function setupTestDatabase() {
  const baseDbUrl = getBaseDatabaseUrl();
  await ensureTemplateDatabase(baseDbUrl);

  const parsedBase = new URL(baseDbUrl);
  const dbName = `neronet_t_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  const maintenancePool = new Pool({
    connectionString: baseDbUrl,
    max: 2,
    connectionTimeoutMillis: 10000
  });

  try {
    await leaveTemplate(maintenancePool);

    // Fast clone from template database (~10-20ms)
    await maintenancePool.query(`CREATE DATABASE "${dbName}" TEMPLATE "${TEMPLATE_DB_NAME}"`);
  } finally {
    await maintenancePool.end();
  }

  // Configure runtime environment for this test file
  const testDbUrl = new URL(baseDbUrl);
  testDbUrl.pathname = `/${dbName}`;

  process.env.DATABASE_URL = testDbUrl.toString();
  process.env.PGDATABASE = dbName;
  process.env.DB_TYPE = 'postgres';

  setUsePostgres(true);
  await getDistributedLeaderService().stop();
  await closeDatabase(); // Discard any prior pool instance

  const pool = getPgPool();

  const cleanup = async () => {
    // Audit writes are not awaited by the code under test. Dropping the database
    // under one that is still running kills its connection mid-transaction.
    await settleAuditWrites();
    const unknown = await unknownValkeyKeys();

    // The leader holds an advisory lock on a checked-out client. pool.end()
    // waits for that client, so release leadership before draining the pool.
    await getDistributedLeaderService().stop();

    try {
      await closeDatabase();
    } catch (e) {
      // ignore
    }

    const dropPool = new Pool({
      connectionString: baseDbUrl,
      max: 1,
      connectionTimeoutMillis: 10000
    });

    try {
      // DROP DATABASE ... WITH (FORCE) terminates open backends and drops DB
      await dropPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } catch (err) {
      logger.warn(`Failed to drop test database ${dbName}: ${err.message}`);
    } finally {
      await dropPool.end();
      process.env.DATABASE_URL = baseDbUrl;
    }
    if (unknown.length > 0) throw new Error(`KEY_KINDS in db/valkey.js does not name: ${unknown.join(', ')}`);
  };

  return {
    pool,
    dbName,
    cleanup
  };
}

module.exports = {
  setupTestDatabase,
  ensureTemplateDatabase,
  TEMPLATE_DB_NAME
};
