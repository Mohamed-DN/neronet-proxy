// What the console must find again after the power went: its keys, and its judgement while devices have not yet reported
// and the clock is not yet right.
const { describe, it, before, after, beforeEach, afterEach, mock } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { setupTestDatabase } = require('./helpers/db');
const { closeValkey } = require('../db/valkey');
const { keepFile } = require('../utils/keepFile');
const { steadyMs } = require('../utils/steadyClock');
const AlertService = require('../services/AlertService');
const ServiceAccess = require('../services/ServiceAccess');
const WholeNetwork = require('../services/WholeNetwork');

const HOUR = 3_600_000;

describe('keys on the disk', () => {
  let folder;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'power-cut-'));
  });
  afterEach(() => {
    mock.restoreAll();
    fs.rmSync(folder, { recursive: true });
  });

  it('are on the disk before they have their name, and the name is after', () => {
    for (const once of [false, true]) {
      const steps = [];
      const opened = new Map();
      const { openSync, fsyncSync, linkSync, renameSync } = fs;
      mock.method(fs, 'openSync', (file, ...rest) => {
        const fd = openSync(file, ...rest);
        opened.set(fd, file === folder ? 'folder' : 'content');
        return fd;
      });
      mock.method(fs, 'fsyncSync', (fd) => (steps.push(opened.get(fd)), fsyncSync(fd)));
      mock.method(fs, 'linkSync', (...names) => (steps.push('name'), linkSync(...names)));
      mock.method(fs, 'renameSync', (...names) => (steps.push('name'), renameSync(...names)));
      const file = path.join(folder, `key-${once}`);
      keepFile(file, 'a key', { once });
      mock.restoreAll();
      assert.deepStrictEqual(steps, ['content', 'name', 'folder']);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'a key');
      assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.throws(() => keepFile(path.join(folder, 'key-true'), 'another', { once: true }), { code: 'EEXIST' });
    assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['key-false', 'key-true']);
  });

  it('are one for the peerings, also when two processes make them at once', () => {
    // Between the look and the writing, the other process has written its own.
    const script = `
      const crypto = require('node:crypto'); const fs = require('node:fs');
      const other = crypto.generateKeyPairSync('ed25519').privateKey;
      const make = crypto.generateKeyPairSync;
      crypto.generateKeyPairSync = (...args) => {
        fs.writeFileSync(process.env.SOVEREIGN_PEERING_KEY_PATH, other.export({ type: 'pkcs8', format: 'pem' }));
        return make(...args);
      };
      const own = require('./services/PeeringEngine').getLocalEd25519KeyPair().privateKey;
      process.stdout.write('same: ' + own.equals(other) + '\\n');
      process.exit(0);`;
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, SOVEREIGN_PEERING_KEY_PATH: path.join(folder, 'peering_identity.pem') },
      encoding: 'utf8'
    });
    assert.match(out, /same: true/);
  });

  it('are made anew for the audit log if an earlier version left an empty file', () => {
    const file = path.join(folder, 'audit_checkpoint_ed25519.pem');
    fs.writeFileSync(file, '');
    // Its own process: the service keeps the key it has read.
    const sign = () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          "console.log('id=' + JSON.stringify(require('./services/AuditChainService').AuditChainService.getPublicKey()))"
        ],
        {
          cwd: path.join(__dirname, '..'),
          env: { ...process.env, SOVEREIGN_DATA_DIR: folder, SOVEREIGN_AUDIT_SIGNING_KEY: '' },
          encoding: 'utf8'
        }
      ).match(/^id=(.+)$/m)[1];
    const first = sign();
    assert.match(fs.readFileSync(file, 'utf8'), /END PRIVATE KEY/);
    assert.strictEqual(sign(), first);
  });
});

describe('while the clock is not yet right', () => {
  let dbHelper;
  const real = { now: Date.now, steady: performance.now.bind(performance) };
  let ran = 0;
  let jumped = 0;

  before(async () => {
    dbHelper = await setupTestDatabase();
    Date.now = () => real.now() + ran + jumped;
    performance.now = () => real.steady() + ran;
  });
  after(async () => {
    Date.now = real.now;
    delete performance.now;
    closeValkey();
    await dbHelper.cleanup();
  });

  /** Runs a look until it has happened once more. */
  const next = async (count) => {
    const from = count();
    for (let i = 0; i < 200 && count() < from + 2; i++) await new Promise((done) => setTimeout(done, 10));
    assert.ok(count() >= from + 2, 'the sweeper does not run');
  };

  it('counts from the start, and again from every jump', () => {
    assert.ok(steadyMs() < 5 * 60_000);
    ran += HOUR;
    assert.ok(steadyMs() >= HOUR);
    jumped += 5 * HOUR;
    assert.ok(steadyMs() < 1000);
    ran += HOUR;
    jumped += 900; // what a clock is slewed by
    assert.ok(steadyMs() >= HOUR);
    jumped -= 2 * HOUR;
    assert.ok(steadyMs() < 1000);
  });

  it('reports no device as silent and moves no home network', async () => {
    const looks = [];
    const query = dbHelper.pool.query.bind(dbHelper.pool);
    mock.method(dbHelper.pool, 'query', (text, values, ...rest) => {
      if (/device_silent|silent/.test(String(text)) && typeof values?.[0] === 'boolean') looks.push(values[0]);
      return query(text, values, ...rest);
    });
    let moves = 0;
    mock.method(WholeNetwork, 'takeOver', async () => (moves++, []));
    AlertService.startSweeper(10);
    ServiceAccess.startSweeper(10);
    try {
      ran += HOUR;
      await next(() => looks.length);
      await next(() => moves);
      assert.strictEqual(looks.at(-1), true);

      jumped += 3 * HOUR;
      await next(() => looks.length);
      const from = moves;
      await next(() => looks.length);
      assert.strictEqual(looks.at(-1), false, 'nobody could report in the hours that were jumped over');
      assert.strictEqual(moves, from);

      ran += HOUR;
      await next(() => looks.length);
      await next(() => moves);
      assert.strictEqual(looks.at(-1), true);
    } finally {
      ServiceAccess.stopSweeper();
      mock.restoreAll();
    }
  });
});
