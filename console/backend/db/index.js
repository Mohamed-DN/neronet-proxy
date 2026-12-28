const { Pool } = require('pg');
const dbConfig = require('../config/database');
const logger = require('../utils/logger');

let pgPoolInstance = null;

function getPgPool() {
  if (pgPoolInstance) {
    return pgPoolInstance;
  }

  const poolConfig = dbConfig.postgres.connectionString
    ? {
        connectionString: dbConfig.postgres.connectionString,
        max: dbConfig.postgres.max,
        idleTimeoutMillis: dbConfig.postgres.idleTimeoutMillis,
        connectionTimeoutMillis: dbConfig.postgres.connectionTimeoutMillis,
        ssl: dbConfig.postgres.ssl
      }
    : {
        host: dbConfig.postgres.host,
        port: dbConfig.postgres.port,
        user: dbConfig.postgres.user,
        password: dbConfig.postgres.password,
        database: dbConfig.postgres.database,
        max: dbConfig.postgres.max,
        idleTimeoutMillis: dbConfig.postgres.idleTimeoutMillis,
        connectionTimeoutMillis: dbConfig.postgres.connectionTimeoutMillis,
        ssl: dbConfig.postgres.ssl
      };

  // A server that went away without a word (its machine lost power, a firewall forgot the connection) is noticed.
  pgPoolInstance = new Pool({ ...poolConfig, keepAlive: true, keepAliveInitialDelayMillis: 10_000 });

  pgPoolInstance.on('error', (err) => {
    logger.error(`PostgreSQL pool unexpected error: ${err.message}`);
  });
  // The pool listens only to its idle clients. A client that is checked out when its connection dies
  // emits 'error' on itself, and with no listener Node throws it and the console stops (a windows-app
  // run lost its backend that way when PostgreSQL dropped every connection). Every client the pool
  // makes gets a listener for its whole life; the query or transaction in progress still fails, and
  // the pool discards the broken client when it is released.
  pgPoolInstance.on('connect', (client) => {
    client.on('error', (err) => {
      logger.warn(`PostgreSQL connection lost while in use: ${err.message}`);
    });
  });

  return pgPoolInstance;
}

/**
 * Returns the active database connection pool.
 * Kept as getDatabase for compatibility with legacy call sites.
 */
function getDatabase() {
  return getPgPool();
}

/** Whether this error says that the database cannot be reached or is not up yet, and nothing about what it was asked. */
function databaseIsAway(err) {
  // 57P01 to 57P03: it is stopping, or starting up. 08: the connection failed.
  return (
    [
      'EAI_AGAIN',
      'ENOTFOUND',
      'ECONNREFUSED',
      'ECONNRESET',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ETIMEDOUT',
      'EPIPE'
    ].includes(err?.code) ||
    /^(57P0[123]|08\w{3})$/.test(err?.code ?? '') ||
    /^Connection terminated/.test(err?.message ?? '')
  );
}

/**
 * Waits until the database answers, for the programs that the installer runs. While containers come and go, an engine can
 * leave names unanswered for most of a minute (Podman 4.9 did, 45 seconds once), and the installer takes a failure for the end of what
 * it is doing. The server itself gives up sooner, because those who ask it ask again.
 */
async function databaseAnswers(patience = 90_000) {
  dbConfig.postgres.connectionTimeoutMillis = 10_000;
  const until = Date.now() + patience;
  for (;;) {
    try {
      return await getPgPool().query('SELECT 1');
    } catch (err) {
      // 57P03: the database is starting up.
      const away =
        ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', '57P03'].includes(err.code) || /timeout/i.test(err.message);
      if (!away || Date.now() > until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

async function closeDatabase() {
  if (pgPoolInstance) {
    const pool = pgPoolInstance;
    pgPoolInstance = null;
    try {
      await pool.end();
      logger.info('PostgreSQL connection pool closed.');
    } catch (err) {
      logger.error('Error closing PostgreSQL pool:', err);
    }
  }
}

function closeSqlite() {
  // No-op kept for legacy interface compatibility
}

async function query(text, params = []) {
  const pool = getPgPool();
  return await pool.query(text, params);
}

async function transaction(callback) {
  const pool = getPgPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    // On a connection that died it fails too, and what went wrong is the first error.
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function checkHealth() {
  try {
    const pool = getPgPool();
    const res = await pool.query('SELECT 1 as alive');
    if (res && res.rows && res.rows[0].alive === 1) {
      return { status: 'connected', type: 'postgresql', version: '18' };
    }
  } catch (err) {
    return { status: 'disconnected', type: 'postgresql', error: err.message };
  }
  return { status: 'disconnected', type: 'postgresql', error: 'No response' };
}

function isPostgres() {
  return true;
}

function setUsePostgres() {
  // No-op: PostgreSQL is the only supported database
}

module.exports = {
  getPgPool,
  getDatabase,
  closeDatabase,
  databaseAnswers,
  databaseIsAway,
  closeSqlite,
  query,
  transaction,
  checkHealth,
  isPostgres,
  setUsePostgres
};
