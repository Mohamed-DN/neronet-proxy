// tools/nero.ps1 against the real server, over https: the program that people use signs as the server reads (ADR 0108).
// The key lies in a file here. In Windows it is made by CNG, which scripts/ci/windows-nero.ps1 tries with PowerShell 5.1.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');

const PROGRAM = path.resolve(__dirname, '../../../tools/nero.ps1');
const PASSWORD = 'Correct horse battery 1';
const ID = 'usr-ps1';
const there = spawnSync('pwsh', ['-NoProfile', '-Command', '1']).status === 0;
// The runners of GitHub have it: there a missing one is a fault and not a reason to pass.
const skip = there || process.env.CI ? false : 'PowerShell is not installed';

it('nero.ps1 is the file whose sum stands beside it', () => {
  const sum = crypto.createHash('sha256').update(fs.readFileSync(PROGRAM)).digest('hex');
  assert.strictEqual(fs.readFileSync(`${PROGRAM}.sha256`, 'utf8'), `${sum}  nero.ps1\n`);
});

describe('nero.ps1', { skip }, () => {
  let db;
  let app;
  let server;
  let home;
  let address;
  let headers;

  /** Runs the program. `said` is called with all it wrote so far. */
  const run = (args, { input, said = () => {}, profile = '' } = {}) =>
    new Promise((resolve, reject) => {
      const env = {
        ...process.env,
        HOME: home,
        SSL_CERT_FILE: path.join(home, 'cert.pem'),
        POWERSHELL_TELEMETRY_OPTOUT: '1',
        NERONET_PROFILE: profile
      };
      const child = spawn('pwsh', ['-NoProfile', '-File', PROGRAM, ...args], { env });
      let out = '';
      child.stdout.on('data', (data) => {
        out += data;
        Promise.resolve(said(out)).catch(reject);
      });
      child.stderr.on('data', (data) => (out += data));
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end(input);
    });
  const json = ({ out }) => JSON.parse(out.trim().split('\n').at(-1));

  before(async () => {
    db = await setupTestDatabase();
    await db.pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ('org-ps1', 'org-ps1', 'org-ps1', 'open')`
    );
    await db.pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, $2, 'user', 'org-ps1')`,
      [ID, await bcrypt.hash(PASSWORD, 4)]
    );
    await db.pool.query(
      `INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-ps1', $1, 'org-ps1', 'owner')`,
      [ID]
    );
    await db.pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, last_heartbeat)
       VALUES ('node-ps1', 'org-ps1', 'Café', '100.64.88.1', 'fd00:88::1', 'node-ps1', 'CLIENT_ORIGIN', $1, NOW())`,
      [ID]
    );
    headers = {
      Authorization: `Bearer ${await issueConsoleTestToken({ sub: ID, id: ID, username: ID, role: 'user', organization_id: 'org-ps1' })}`
    };
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'nero-ps1-'));
    const at = (name) => path.join(home, name);
    execFileSync(
      'openssl',
      `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout ${at('key.pem')} -out ${at('cert.pem')}`.split(
        ' '
      ),
      { stdio: 'ignore' }
    );
    app = createApp();
    server = https.createServer({ key: fs.readFileSync(at('key.pem')), cert: fs.readFileSync(at('cert.pem')) }, app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    address = `https://localhost:${server.address().port}`;
  });

  after(async () => {
    server?.closeAllConnections();
    await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
    fs.rmSync(home, { recursive: true, force: true });
    await closeValkey();
    await db.teardown?.();
  });

  const kept = () => path.join(home, '.config/neronet/manage.json');

  it('is connected by its code, reads, tries, prepares, and is over when it is revoked', async () => {
    let answered = false;
    let look;
    const connected = await run(['connect', `${address}/`], {
      said: async (out) => {
        const code = /^Code: (\S+)$/m.exec(out)?.[1];
        const words = /these words: (.*)$/m.exec(out)?.[1];
        if (answered || !code || !words) return;
        answered = true;
        look = (await request(app).post('/api/manage-keys/look').set(headers).send({ code })).body.program;
        // Worked out by the program itself, and the same as on the page.
        assert.strictEqual(look.words.join(' '), words);
        const made = await request(app)
          .post('/api/manage-keys')
          .set(headers)
          .send({
            name: 'Automation',
            can: { devices: 'write', services: 'read' },
            days: 1,
            code,
            fingerprint: look.fingerprint,
            current_password: PASSWORD
          });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      }
    });
    assert.strictEqual(connected.code, 0, connected.out);
    assert.deepStrictEqual(json(connected).can, { devices: 'write', services: 'read' });
    assert.match(look.program, /^nero\.ps1/);
    assert.strictEqual(fs.statSync(kept()).mode & 0o777, 0o600);
    assert.ok(!connected.out.includes(JSON.parse(fs.readFileSync(kept(), 'utf8')).id), 'the key is never printed');

    const state = await run(['state']);
    assert.deepStrictEqual([state.code, json(state).state], [0, 'open']);
    // Another name has a key of its own, and none yet.
    const second = await run(['state'], { profile: 'second' });
    assert.match(json(second).error, /^There is no key here/);
    assert.match(json(await run(['state'], { profile: '../second' })).error, /^NERONET_PROFILE takes/);
    const devices = json(await run(['get', 'devices'])).devices;
    assert.deepStrictEqual(
      devices.map(({ id, name }) => [id, name]),
      [['node-ps1', 'Café']]
    );
    const refused = await run(['get', 'users']);
    assert.deepStrictEqual([refused.code, json(refused).code], [2, 'not_for_this_key']);

    const file = path.join(home, 'changes.json');
    fs.writeFileSync(
      file,
      '\ufeff' + JSON.stringify([{ do: 'device.rename', node_id: 'node-ps1', name: 'Caffè «1»' }], null, 2)
    );
    const tried = await run(['try', file]);
    assert.deepStrictEqual([tried.code, json(tried).plan.state], [0, 'dry_run'], tried.out);
    const act = 'act-of-the-first-test';
    const done = await run(['do', file, act]);
    assert.deepStrictEqual([done.code, json(done).plan.state], [0, 'waiting'], done.out);
    // The same again, one change without a list around it, from the standard input: still the same plan.
    const again = await run(['do', '-', act], {
      input: JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8').slice(1))[0])
    });
    assert.strictEqual(json(again).plan.id, json(done).plan.id);
    const [plan] = (await request(app).get('/api/manage-keys/plans').set(headers)).body.plans;
    const yes = await request(app)
      .post(`/api/manage-keys/plans/${plan.id}/approve`)
      .set(headers)
      .send({ mark: plan.mark });
    assert.strictEqual(yes.status, 200, JSON.stringify(yes.body));
    assert.strictEqual(json(await run(['plan', plan.id])).plan.state, 'applied');
    assert.strictEqual(json(await run(['get', 'devices'])).devices[0].name, 'Caffè «1»');

    await request(app).delete(`/api/manage-keys/${plan.key.id}`).set(headers).expect(200);
    const over = await run(['state']);
    assert.deepStrictEqual([over.code, json(over).state], [3, 'over']);
    assert.strictEqual((await run(['get', 'devices'])).code, 3);
    assert.strictEqual(json(await run(['forget'])).state, 'forgotten');
    assert.ok(!fs.existsSync(kept()));
  });

  it('asks nothing of an address that is not https, of wrong words, or without a key', async () => {
    const [http, none, help, wrong] = await Promise.all([
      run(['connect', address.replace('https', 'http')]),
      run(['get', 'devices']),
      run(['help']),
      run(['devices'])
    ]);
    assert.deepStrictEqual([http.code, none.code, help.code, wrong.code], [1, 1, 0, 1]);
    assert.match(help.out, /^connect ADDRESS/m);
  });

  it('does not talk to a server whose certificate nobody vouches for', async () => {
    const cert = path.join(home, 'cert.pem');
    const good = fs.readFileSync(cert);
    fs.writeFileSync(cert, '');
    const { code, out } = await run(['connect', address]);
    fs.writeFileSync(cert, good);
    assert.strictEqual(code, 4, out);
    assert.match(json({ out }).error, /certificate/);
    assert.ok(!fs.existsSync(kept()), 'no key is made for it');
  });
});
