// The whole log, written on the server.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setupTestDatabase } = require('./helpers/db');
const { run } = require('../scripts/export-log');
const { AuditChainService } = require('../services/AuditChainService');
const { settleAuditWrites } = require('../utils/audit');

describe('scripts/export-log.js', () => {
  let db;
  let dir;
  const append = (organizationId, message, more = {}) =>
    AuditChainService.appendEvent({ eventType: 'EXPORT_PROBE', organizationId, message, ...more });
  const stored = async () =>
    JSON.parse(JSON.stringify((await db.pool.query('SELECT * FROM audit_events ORDER BY sequence_num, id')).rows));
  const entriesOf = (text) =>
    text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  /** What the command writes and says. */
  async function output(...args) {
    let text = '';
    const said = [];
    const stdout = {
      write: (part, done) => {
        text += part;
        done();
      }
    };
    await run(args, { stdout, say: (line) => said.push(line) });
    return { entries: entriesOf(text), said: said.join('\n') };
  }

  before(async () => {
    db = await setupTestDatabase();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-log-'));
    await settleAuditWrites();
    await db.pool.query('TRUNCATE audit_events, audit_checkpoints');
    await db.pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ('cmp-export', 'org-default', 'Dark', 'dark', '100.64.99.0/24', TRUE)`
    );
    await append('org-one', 'first');
    await append('org-two', 'second', { targetType: 'compartment', targetId: 'cmp-export' });
    await append(null, 'third', { eventType: 'VAULT_UNLOCKED', metadata: { eventsVerified: 3 } });
  });
  after(async () => {
    await settleAuditWrites();
    if (dir) fs.rmSync(dir, { recursive: true });
    if (db) await db.cleanup();
  });

  it('writes every entry with its number and its fingerprint, and the check of the chain beside it', async () => {
    const { entries, said } = await output();
    assert.deepEqual(entries, await stored());
    assert.deepEqual(
      entries.map((entry) => [Number(entry.sequence_num), entry.message, entry.entry_hash.length]),
      [
        [1, 'first', 64],
        [2, 'second', 64],
        [3, 'third', 64]
      ]
    );
    assert.equal(entries[1].prev_hash, entries[0].entry_hash);
    assert.match(said, /^3 entries written\./);
    assert.match(said, /"valid":true.*"events_count":3/);
  });

  it('writes those of one organization or of a time', async () => {
    const messages = async (...args) => (await output(...args)).entries.map((entry) => entry.message);
    assert.deepEqual(await messages('--organization', 'org-two'), ['second']);
    assert.deepEqual(await messages('--organization', 'org-none'), []);
    const [, second] = await stored();
    // The first moment counts and the last does not.
    assert.deepEqual(await messages('--since', second.created_at), ['second', 'third']);
    assert.deepEqual(await messages('--until', second.created_at), ['first']);
    assert.deepEqual(await messages('--until', '2020-01-01'), []);
    assert.equal((await messages('--since', '2020-01-01T00:00+02:00', '--until', '2999-12-31')).length, 3);
  });

  it('refuses what it does not understand', async () => {
    for (const args of [['--limit', '3'], ['--out', ''], ['--since', 'yesterday'], ['all'], ['--until']]) {
      await assert.rejects(output(...args), /usage|not a date/, args.join(' '));
    }
  });

  it('makes a file for its own user alone and leaves one that is there as it is', async () => {
    const file = path.join(dir, 'log.jsonl');
    const { entries, said } = await output('--out', file);
    assert.deepEqual(entries, [], 'nothing goes to the standard output');
    assert.ok(said.includes(`3 entries written to ${file}.`));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(entriesOf(fs.readFileSync(file, 'utf8')), await stored());

    fs.writeFileSync(file, 'mine');
    await assert.rejects(output('--out', file), /is there already/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
    const link = path.join(dir, 'link.jsonl');
    fs.symlinkSync(path.join(dir, 'elsewhere'), link);
    await assert.rejects(output('--out', link), /is there already/);
    assert.ok(!fs.existsSync(path.join(dir, 'elsewhere')));
  });

  it('leaves no file behind when it does not come to its end', async () => {
    const file = path.join(dir, 'half.jsonl');
    await assert.rejects(output('--since', '2026-13-01', '--out', file), /out of range/);
    assert.ok(!fs.existsSync(file));
  });

  it('gives only entries to the standard output, and no secret to either', () => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [require.resolve('../scripts/export-log')], {
      encoding: 'utf8',
      timeout: 60_000
    });
    assert.equal(status, 0, stderr);
    assert.equal(entriesOf(stdout).length, 3);
    assert.match(stderr, /3 entries written/);
    const { AUDIT_HMAC_SECRET, JWT_SECRET } = require('../config/env');
    const password = new URL(process.env.DATABASE_URL).password;
    for (const secret of [AUDIT_HMAC_SECRET, JWT_SECRET, password]) {
      assert.ok(secret && !stdout.includes(secret) && !stderr.includes(secret));
    }
    const refused = spawnSync(process.execPath, [require.resolve('../scripts/export-log'), '--nothing'], {
      encoding: 'utf8',
      timeout: 60_000
    });
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.match(refused.stderr, /usage/);
  });

  it('says where the chain is broken, without what the fingerprint should be', async () => {
    await db.pool.query("UPDATE audit_events SET message = 'changed' WHERE sequence_num = 2");
    const { entries, said } = await output();
    assert.equal(entries.length, 3);
    assert.match(said, /"valid":false,"broken_at_sequence":2/);
    assert.doesNotMatch(said, /expected_hash/);
    await db.pool.query("UPDATE audit_events SET message = 'second' WHERE sequence_num = 2");
  });

  it('reads one moment of the log, however long that takes', async () => {
    await db.pool.query(
      `INSERT INTO audit_events (event_type, message) SELECT 'EXPORT_PROBE', 'many ' || n FROM generate_series(1, 2100) n`
    );
    const there = await stored();
    let text = '';
    let parts = 0;
    const stdout = {
      write: (part, done) => {
        text += part;
        parts += 1;
        db.pool
          .query("INSERT INTO audit_events (event_type, message) VALUES ('EXPORT_PROBE', 'later')")
          .then(() => done(), done);
      }
    };
    await run([], { stdout, say: () => {} });
    assert.ok(parts > 1);
    assert.deepEqual(entriesOf(text), there);
  });
});
