#!/usr/bin/env node
// Writes the whole log, one entry a line as JSON, with its numbers in the chain and its fingerprints. No session is given
// these (ADR 0098), and the entries about hidden groups are in it too: whoever gets the file can read them.
// Usage: node scripts/export-log.js [--organization <id>] [--since <date>] [--until <date>] [--out <file>]
// A date is 2026-12-31 or 2026-12-31T18:00Z, in UTC unless it says otherwise. --since is the first moment that counts and
// --until the first that does not. Without --out the entries go to the standard output, and all else to the standard error.
const fs = require('fs');
const { parseArgs } = require('util');
const { getPgPool, closeDatabase } = require('../db/index');
const { AuditChainService } = require('../services/AuditChainService');

const USAGE =
  'usage: node scripts/export-log.js [--organization <id>] [--since <date>] [--until <date>] [--out <file>]';
const BATCH = 1000;
const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

function optionsFrom(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: Object.fromEntries(['organization', 'since', 'until', 'out'].map((name) => [name, { type: 'string' }]))
    }));
  } catch (err) {
    throw new Error(`${err.message}\n${USAGE}`, { cause: err });
  }
  for (const [name, value] of Object.entries(values)) if (!value) throw new Error(`--${name} is empty\n${USAGE}`);
  for (const name of ['since', 'until']) {
    if (values[name] && !DATE.test(values[name])) throw new Error(`--${name} is not a date like 2026-12-31`);
  }
  return values;
}

/** A new file for this user alone. One that is there stays as it is. */
async function newFile(path) {
  try {
    return await fs.promises.open(path, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`${path} is there already and stays as it is`, { cause: err });
    throw err;
  }
}

const toStream = (stream) => (text) =>
  new Promise((resolve, reject) => {
    stream.write(text, (err) => (err ? reject(err) : resolve()));
  });

/** Hands the entries to `write`. Returns how many, and what the check of the whole chain says of the same moment. */
async function exportLog({ organization, since, until }, write) {
  const conditions = ['TRUE'];
  const params = [];
  for (const [value, condition] of [
    [organization, 'organization_id ='],
    [since, 'created_at >='],
    [until, 'created_at <']
  ]) {
    if (value !== undefined) conditions.push(`${condition} $${params.push(value)}`);
  }
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query(
      `DECLARE entries NO SCROLL CURSOR FOR SELECT * FROM audit_events
        WHERE ${conditions.join(' AND ')} ORDER BY sequence_num ASC, id ASC`,
      params
    );
    let count = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH ${BATCH} FROM entries`);
      if (rows.length === 0) break;
      await write(rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
      count += rows.length;
    }
    const chain = await AuditChainService.verifySnapshot(client);
    await client.query('COMMIT');
    return { count, chain };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function run(args, { stdout = process.stdout, say = console.error } = {}) {
  const { out, ...which } = optionsFrom(args);
  const file = out ? await newFile(out) : null;
  let written;
  try {
    written = await exportLog(which, file ? (text) => file.appendFile(text) : toStream(stdout));
    await file?.sync();
  } catch (err) {
    // Half of it would look like all of it.
    if (file) await fs.promises.unlink(out);
    throw err;
  } finally {
    await file?.close();
  }
  say(`${written.count} entries written${out ? ` to ${out}` : ''}.`);
  // What the fingerprint of a changed entry would have to be is nothing to pass on.
  const told = JSON.stringify(written.chain, (key, value) => (key === 'expected_hash' ? undefined : value));
  say(`Check of the whole chain: ${told}`);
}

if (require.main === module) {
  // The standard output is for the entries. Whoever reads it may stop before the end, which the write says too.
  console.log = console.error;
  process.stdout.on('error', () => {});
  run(process.argv.slice(2))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}

module.exports = { run };
