// A new version on a copy of the data (ADR 0078): closed until the guide has checked it, and then opened by a start.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setupTestDatabase } = require('./helpers/db');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');

const root = path.join(__dirname, '..');

describe('a new version before its checks', () => {
  let helper, pool, folder, env;
  const running = [];

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'closed-'));
    env = { ...process.env, SOVEREIGN_DATA_DIR: folder, HOST: '0.0.0.0' };
    // The newest migration is still to come: the data is that of the version before.
    await pool.query("DELETE FROM _migrations WHERE name = '128_service_checks.sql'");
    await pool.query('DROP TABLE service_checks');
    await CryptoShreddingService.getOrCreateOrgDEK('org-default');
  });
  after(async () => {
    for (const child of running) child.kill('SIGKILL');
    fs.rmSync(folder, { recursive: true, force: true });
    await helper.cleanup();
  });

  const file = () => path.join(folder, 'closed');
  const start = async (more = {}) => {
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, () => {
        const { port: free } = s.address();
        s.close(() => resolve(free));
      });
    });
    const child = spawn(process.execPath, ['start.js'], {
      cwd: root,
      env: { ...env, PORT: String(port), ...more },
      stdio: 'ignore'
    });
    running.push(child);
    const ask = (method, target, { host = '127.0.0.1', headers = {}, body = '' } = {}) =>
      new Promise((resolve, reject) => {
        const req = http.request({ host, port, method, path: target, headers }, (res) => {
          let text = '';
          res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, text, res }));
        });
        req.on('error', reject).on('upgrade', () => reject(new Error('a WebSocket was accepted')));
        req.end(body);
      });
    for (let i = 0; ; i++) {
      const up = await ask('GET', '/api/health').catch(() => null);
      if (up?.status === 200) return { ask, child, up };
      assert.ok(i < 150, 'it does not start');
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const stop = (child) => new Promise((resolve) => (child.on('exit', resolve), child.kill('SIGTERM')));
  const check = (more = {}) => {
    const { stdout, status } = spawnSync(process.execPath, ['scripts/check-update.js'], {
      cwd: root,
      env: { ...env, ...more },
      encoding: 'utf8'
    });
    return { status, ...JSON.parse(stdout.match(/^NERONET-CHECK (.*)$/m)[1]) };
  };

  it('brings the database to its version, refuses everybody, and stays closed whatever the file says but "checked"', async () => {
    assert.strictEqual(check().failed, 'migrations');
    for (const text of ['closed', '', 'checked?']) {
      fs.writeFileSync(file(), text);
      const { ask, child } = await start();
      for (const [method, target] of [
        ['GET', '/'],
        ['POST', '/api/auth/login'],
        ['POST', '/v4/control/register'],
        ['POST', '/v4/control/heartbeat'],
        ['GET', '/api/alerts'],
        ['GET', '/metrics'],
        ['DELETE', '/api/nodes/any']
      ]) {
        const { status, text: said, res } = await ask(method, target, { headers: { Authorization: 'Bearer any' } });
        assert.strictEqual(status, 503, `${method} ${target}`);
        assert.strictEqual(JSON.parse(said).code, 'updating');
        assert.strictEqual(res.headers['retry-after'], '30');
      }
      const upgrade = { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13' };
      upgrade['Sec-WebSocket-Key'] = crypto.randomBytes(16).toString('base64');
      assert.strictEqual((await ask('GET', '/ws/topology', { headers: upgrade })).status, 503);
      const outside = Object.values(os.networkInterfaces()).flat();
      const host = outside.find((a) => a.family === 'IPv4' && !a.internal)?.address;
      if (host)
        assert.strictEqual((await ask('GET', '/api/health', { host })).status, 503, 'health for the engine only');
      await stop(child);
      assert.strictEqual(fs.readFileSync(file(), 'utf8'), text);
    }
  });

  it('loads nothing that answers or works by itself', () => {
    const loaded = execFileSync(
      process.execPath,
      ['-e', "require('./services/Closed'); require('./closed'); console.log(Object.keys(require.cache).join('\\n'))"],
      { cwd: root, env, encoding: 'utf8' }
    )
      .split('\n')
      .filter((f) => f.startsWith(root) && !f.includes('node_modules'))
      .map((f) => path.relative(root, f));
    assert.deepStrictEqual(
      loaded.filter((f) => /^(routes|modules|services|ws|middleware|server)/.test(f)),
      ['services/Closed.js']
    );
  });

  it('is checked without a change, and says codes and counts only', async () => {
    const content = (table) => `SELECT md5(string_agg(t::text, '' ORDER BY t::text)) AS "${table}" FROM ${table} t`;
    const changes = async () =>
      Promise.all(['nodes', 'organization_keys', 'mesh_epochs'].map(async (t) => (await pool.query(content(t))).rows));
    const was = await changes();
    const good = check();
    assert.strictEqual(good.status, 0);
    assert.ok(good.migrations > 100 && good.organizations >= 1 && good.devices >= 1, JSON.stringify(good));
    assert.deepStrictEqual(await changes(), was);
    const { failed, status } = check({ SOVEREIGN_SHRED_KEK_SECRET: 'another-secret-another-secret-another-secret' });
    assert.deepStrictEqual([failed, status], ['secrets', 1]);
  });

  it('opens at the start after its checks, and does not call the update a time off', async () => {
    await pool.query(`INSERT INTO server_alive (seen_at) VALUES (NOW() - INTERVAL '10 minutes')
      ON CONFLICT (only_row) DO UPDATE SET seen_at = EXCLUDED.seen_at`);
    fs.writeFileSync(file(), 'closed');
    await stop((await start()).child);
    fs.writeFileSync(file(), 'checked');
    const { ask, up, child } = await start();
    assert.ok(!fs.existsSync(file()));
    assert.strictEqual(JSON.parse(up.text).status, 'ok');
    assert.notStrictEqual((await ask('POST', '/api/auth/login')).status, 503);
    assert.strictEqual((await pool.query('SELECT 1 FROM server_stops')).rowCount, 0);
    await stop(child);
  });
});
