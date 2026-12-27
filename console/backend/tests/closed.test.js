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
  const ask = (what, more = {}) =>
    spawnSync(process.execPath, ['scripts/check-update.js', what], {
      cwd: root,
      env: { ...env, ...more },
      encoding: 'utf8'
    });
  const migrated = async () => {
    for (let i = 0; !ask('migrated').stdout.startsWith('NERONET-CHECK {'); i++)
      assert.ok(i < 100, 'the migrations do not end');
  };
  const check = (more = {}) => {
    const { stdout, status } = ask('all', more);
    return { status, ...JSON.parse(stdout.match(/^NERONET-CHECK (.*)$/m)[1]) };
  };

  // A file loaded before the program: it breaks one of its modules, or whatever else is asked.
  const shim = (inKeys, first = '', module = 'ControlPlaneKeyService') => {
    const at = path.join(folder, `shim-${crypto.randomUUID()}.js`);
    const broken = `const { Module } = require('module'); const load = Module._load;
      Module._load = function (name, ...rest) { if (/${module}$/.test(name)) { ${inKeys} } return load.call(this, name, ...rest); };`;
    fs.writeFileSync(at, first + (inKeys ? broken : ''));
    return at;
  };

  it('brings the database to its version, refuses everybody, and stays closed whatever the file says but "checked"', async () => {
    assert.strictEqual(check().failed, 'open');
    fs.writeFileSync(file(), 'closed');
    assert.strictEqual(check().failed, 'migrations');
    const early = ask('migrated');
    assert.deepStrictEqual([early.status, early.stdout], [0, 'NERONET-WAIT\n'], 'the guide would go on before the end');
    // A long migration: whoever asks meanwhile is answered.
    const slow = await pool.connect();
    await slow.query('SELECT pg_advisory_lock(7429100)');
    const waits = await start();
    assert.strictEqual((await waits.ask('GET', '/')).status, 503);
    assert.strictEqual(ask('migrated').stdout, 'NERONET-WAIT\n');
    await slow.query('SELECT pg_advisory_unlock(7429100)');
    slow.release();
    await migrated();
    await stop(waits.child);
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

  it('leaves the database alone while a restore is not finished', async () => {
    // Half restored: with the migrations it would be a new and empty server.
    await pool.query("DELETE FROM _migrations WHERE name = '128_service_checks.sql'");
    await pool.query('ALTER TABLE service_checks RENAME TO kept');
    try {
      fs.writeFileSync(file(), 'restoring\n');
      const { ask, child } = await start();
      assert.strictEqual((await ask('POST', '/api/auth/login')).status, 503);
      assert.strictEqual((await ask('POST', '/v4/control/heartbeat')).status, 503);
      await new Promise((r) => setTimeout(r, 1500));
      const { rows } = await pool.query("SELECT to_regclass('service_checks') AS made");
      assert.strictEqual(rows[0].made, null, 'the migrations ran on half a restore');
      await stop(child);
      assert.strictEqual(fs.readFileSync(file(), 'utf8'), 'restoring\n');
    } finally {
      await pool.query('DROP TABLE IF EXISTS service_checks');
      await pool.query('ALTER TABLE kept RENAME TO service_checks');
      await pool.query("INSERT INTO _migrations (name) VALUES ('128_service_checks.sql') ON CONFLICT DO NOTHING");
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

  it('is checked on the copy only, and says codes and counts only', async () => {
    const content = (table) => `SELECT md5(string_agg(t::text, '' ORDER BY t::text)) AS "${table}" FROM ${table} t`;
    const changes = async () =>
      Promise.all(['nodes', 'organization_keys', 'mesh_epochs'].map(async (t) => (await pool.query(content(t))).rows));
    const was = await changes();
    for (const text of ['checked', null]) {
      if (text) fs.writeFileSync(file(), text);
      else fs.rmSync(file());
      assert.deepStrictEqual([check().failed, check().status], ['open', 1], 'not on a server that people use');
    }
    fs.writeFileSync(file(), 'closed');
    const { failed, status } = check({ SOVEREIGN_SHRED_KEK_SECRET: 'another-secret-another-secret-another-secret' });
    assert.deepStrictEqual([failed, status], ['secrets', 1]);
    assert.deepStrictEqual(await changes(), was, 'what only reads has changed something');
    const good = check();
    assert.strictEqual(good.status, 0);
    assert.ok(good.migrations > 100 && good.organizations >= 1 && good.devices >= 1, JSON.stringify(good));
    assert.strictEqual(fs.readFileSync(file(), 'utf8'), 'closed');
  });

  it('tries what the open start does, and says only a code when that fails', async () => {
    const { stdout, stderr } = spawnSync(
      process.execPath,
      ['-r', shim("throw new Error('postgres://user:word@host')"), 'scripts/check-update.js', 'all'],
      {
        cwd: root,
        env,
        encoding: 'utf8'
      }
    );
    assert.match(stdout, /^NERONET-CHECK \{"failed":"start"[^\n]*\n$/);
    // The same for what works by itself later, and for what only begins when the server is open.
    for (const module of ['NameFilter', 'MetricsCollector', 'topologyServer']) {
      const other = spawnSync(
        process.execPath,
        ['-r', shim("throw new Error('broken')", '', module), 'scripts/check-update.js', 'all'],
        { cwd: root, env, encoding: 'utf8' }
      );
      assert.match(other.stdout, /^NERONET-CHECK \{"failed":"start"/, module);
    }
    assert.strictEqual(stderr, '');
    assert.strictEqual(fs.readFileSync(file(), 'utf8'), 'closed');
  });

  it('does nothing by itself, and may still be given up, while the file is there', async () => {
    const seen = async () => (await pool.query('SELECT seen_at::text FROM server_alive')).rows;
    fs.writeFileSync(file(), 'checked');
    const was = await seen();
    // The last thing before it opens fails.
    const { status } = spawnSync(
      process.execPath,
      ['-r', shim(null, "require('fs').rmSync = () => { throw new Error('no'); }"), 'start.js'],
      {
        cwd: root,
        env: { ...env, PORT: '0' },
        stdio: 'ignore',
        timeout: 60_000
      }
    );
    assert.strictEqual(status, 1);
    assert.strictEqual(fs.readFileSync(file(), 'utf8'), 'checked');
    assert.deepStrictEqual(await seen(), was, 'something began to work by itself');
  });

  it('answers only the gateway beside it on trial, does nothing by itself, and opens without a start', async () => {
    const seen = async () => (await pool.query('SELECT seen_at::text FROM server_alive')).rows;
    fs.writeFileSync(file(), 'trial');
    // Access whose time is over ends on trial too; a device that nobody answers is not held for its silence.
    await pool.query(
      "INSERT INTO users (id, username, email, password_hash) VALUES ('trial-user', 'trial', 'trial', 'x')"
    );
    for (const [n, id, renew] of [
      [1, 'trial-over', false],
      [2, 'trial-silent', true]
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, name, role, is_healthy, public_key, overlay_ipv4, overlay_ipv6, organization_id, user_id, key_expires_at, key_auto_renew)
         VALUES ($1, $1, 'CLIENT_ORIGIN', TRUE, $1, $2, $4, 'org-default', 'trial-user', NOW() - INTERVAL '1 hour', $3)`,
        [id, `100.64.77.${n}`, renew, `fd00:77::${n}`]
      );
    }
    await pool.query(
      "INSERT INTO services (id, organization_id, node_id, name, port) VALUES ('svc-trial', 'org-default', 'trial-silent', 'Photos', 80)"
    );
    await pool.query(
      "INSERT INTO service_grants (id, service_id, subject, expires_at) VALUES ('sgr-trial', 'svc-trial', 'everyone', NOW())"
    );
    await pool.query(
      `INSERT INTO service_links (id, organization_id, service_id, secret_sha256, ends_at)
       VALUES ('lnk-trial', 'org-default', 'svc-trial', repeat('a', 64), NOW())`
    );
    // An access outside its hours, which come in three days.
    await pool.query(
      `INSERT INTO service_grants (id, service_id, subject, node_id, hours_days, hours_from, hours_to, time_zone)
       VALUES ('sgr-hours', 'svc-trial', 'device', 'trial-over',
               ARRAY[EXTRACT(ISODOW FROM NOW() AT TIME ZONE 'UTC' + INTERVAL '3 days')::smallint], '00:00', '12:00', 'UTC')`
    );
    const was = await seen();
    // The names of the network of the containers: the gateway's service is known there.
    const names = shim(
      null,
      `const dns = require('dns/promises'); const lookup = dns.lookup;
       dns.lookup = (name, ...rest) => name === 'gateway' ? [{ address: '172.18.0.9', family: 4 }] : lookup(name, ...rest);`
    );
    const { ask, child } = await start({ NODE_OPTIONS: `-r ${names}` });
    const gateway = { headers: { 'x-nero-peer': '172.18.0.9' } };
    for (const [target, more] of [
      ['/api/auth/login', {}],
      ['/api/auth/login', gateway],
      ['/v4/control/register', {}],
      // A stranger, who asks for the name that the gateway asks for. The web server writes who it is.
      ['/v4/control/register', { headers: { host: 'frontend', 'x-nero-peer': '172.18.0.1' } }],
      ['/api/connect/devices', gateway]
    ]) {
      const { status, text } = await ask('POST', target, more);
      assert.deepStrictEqual([status, JSON.parse(text).code], [503, 'updating'], target);
    }
    assert.notStrictEqual((await ask('POST', '/v4/control/register', gateway)).status, 503);
    const holds = async () =>
      (await pool.query("SELECT id, admission_hold FROM nodes WHERE id LIKE 'trial-%' ORDER BY id")).rows.map((r) => [
        r.id,
        r.admission_hold
      ]);
    // Before the first answer, not at the first round of the sweep.
    assert.deepStrictEqual(await holds(), [
      ['trial-over', 'key_expired'],
      ['trial-silent', null]
    ]);
    assert.strictEqual((await pool.query("SELECT 1 FROM service_grants WHERE id = 'sgr-trial'")).rowCount, 0);
    const outside = "SELECT 1 FROM service_grants WHERE id = 'sgr-hours' AND outside_hours";
    assert.strictEqual((await pool.query(outside)).rowCount, 1, 'an access goes on outside its hours');
    // And at every round, as long as the trial lasts.
    await pool.query("UPDATE service_grants SET outside_hours = FALSE WHERE id = 'sgr-hours'");
    for (let i = 0; (await pool.query(outside)).rowCount === 0; i++) {
      assert.ok(i < 80, 'nobody looks at the hours again');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (let i = 0; (await pool.query('SELECT 1 FROM service_links')).rowCount > 0; i++) {
      assert.ok(i < 80, 'a link goes on after its end');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepStrictEqual(await seen(), was, 'something began to work by itself');
    assert.strictEqual(fs.readFileSync(file(), 'utf8'), 'trial');

    fs.writeFileSync(file(), 'checked');
    for (let i = 0; fs.existsSync(file()); i++) {
      assert.ok(i < 50, 'it does not open');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.notStrictEqual((await ask('POST', '/api/auth/login')).status, 503);
    await stop(child);
  });

  it('opens at the start after its checks, and does not call the update a time off', async () => {
    await pool.query(`INSERT INTO server_alive (seen_at) VALUES (NOW() - INTERVAL '10 minutes')
      ON CONFLICT (only_row) DO UPDATE SET seen_at = EXCLUDED.seen_at`);
    fs.writeFileSync(file(), 'closed');
    const closed = (await start()).child;
    // It answers before it has looked at the database.
    const told = () => pool.query("SELECT 1 FROM server_alive WHERE seen_at > NOW() - INTERVAL '5 minutes'");
    for (let i = 0; (await told()).rowCount === 0; i++) {
      assert.ok(i < 100, 'the copy is not told that it is alive');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await stop(closed);
    fs.writeFileSync(file(), 'checked');
    // What ended while the server was off is over before the first map is given out.
    await pool.query("UPDATE service_grants SET outside_hours = FALSE WHERE id = 'sgr-hours'");
    const { ask, up, child } = await start();
    const { rows } = await pool.query("SELECT outside_hours FROM service_grants WHERE id = 'sgr-hours'");
    assert.deepStrictEqual(rows, [{ outside_hours: true }]);
    assert.ok(!fs.existsSync(file()));
    assert.strictEqual(JSON.parse(up.text).status, 'ok');
    assert.notStrictEqual((await ask('POST', '/api/auth/login')).status, 503);
    assert.strictEqual((await pool.query('SELECT 1 FROM server_stops')).rowCount, 0);
    await stop(child);
  });
});
