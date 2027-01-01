// scripts/ops/database-health.sql: says nothing of a healthy database, and each thing it looks for when it is there.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { setupTestDatabase } = require('./helpers/db');

const SQL = fs.readFileSync(path.join(__dirname, '../../../scripts/ops/database-health.sql'), 'utf8');

describe('the health check of the database', () => {
  let db;
  let pool;

  before(async () => {
    db = await setupTestDatabase('database_health');
    ({ pool } = db);
  });
  after(() => db.cleanup());

  // The same query with another limit, on a connection that is thrown away: the file changes its settings.
  async function ask(limit, other) {
    const sql = limit ? SQL.replace(limit, other) : SQL;
    if (limit) assert.notStrictEqual(sql, SQL, `the file no longer has: ${limit}`);
    const client = await pool.connect();
    try {
      const results = await client.query(sql);
      assert.strictEqual((await client.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'on');
      return results.at(-1).rows.map((row) => row.line);
    } finally {
      client.release(true);
    }
  }

  it('says nothing when all is well', async () => {
    assert.deepStrictEqual(await ask(), []);
  });

  it('tells old transaction numbers', async () => {
    assert.match(
      (await ask('age(datfrozenxid)) > 500000000', 'age(datfrozenxid)) >= 0')).join(),
      /^cleaning is behind: oldest transaction/
    );
    assert.match((await ask('> 600000000', '>= 0')).join(), /^cleaning is behind: oldest row lock/);
  });

  it('tells a transaction left open and who waits for it, without the query', async () => {
    const holder = await pool.connect();
    const waiter = await pool.connect();
    let waiting;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(778899)');
      waiting = waiter.query("SELECT pg_advisory_lock(778899), 'a private word'");
      for (let i = 0; i < 100; i += 1) {
        const { rows } = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%778899%'"
        );
        if (rows.length) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const open = await ask("interval '1 hour'", "interval '0'");
      assert.match(open.join(), /^a transaction is open since \d+ minutes$/);
      const waits = await ask("waitstart < now() - interval '5 minutes'", 'waitstart < now()');
      assert.match(waits.join(), /^[1-9]\d* sessions wait for a lock/);
      assert.doesNotMatch([...open, ...waits].join(), /private|778899/);
    } finally {
      await holder.query('ROLLBACK');
      await waiting;
      holder.release(true);
      waiter.release(true);
    }
  });

  it('tells connections nearly used up and a large log of changes', async () => {
    assert.match((await ask('> 0.9 *', '>= 0 *')).join(), /^connections nearly used up: \d+ of \d+$/);
    assert.match((await ask('sum(size) > 3 *', 'sum(size) > 0 *')).join(), /^the log of changes takes \d+ MiB$/);
  });
});
