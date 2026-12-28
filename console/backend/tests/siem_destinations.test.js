// What a SIEM destination can be set to is sent as set, or refused.
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const request = require('supertest');
const config = require('../config/env');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { FORMATS, SiemExporter } = require('../services/SiemExporter');
const { settleAuditWrites } = require('../utils/audit');

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

describe('SIEM destinations', () => {
  let dbHelper;
  let app;
  let admin;
  const password = config.ADMIN_PASSWORD;
  let dir;
  let key;
  let cert;

  before(async () => {
    dbHelper = await setupTestDatabase();
    app = createApp();
    admin = await issueConsoleTestToken(
      { id: 'usr-admin', username: 'admin', role: 'super-admin' },
      { expiresIn: config.JWT_EXPIRES_IN || '15m' }
    );
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siem-tls-'));
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1'].concat([
        '-subj',
        '/CN=collector',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        path.join(dir, 'key.pem'),
        '-out',
        path.join(dir, 'cert.pem')
      ]),
      { stdio: 'ignore' }
    );
    key = fs.readFileSync(path.join(dir, 'key.pem'));
    cert = fs.readFileSync(path.join(dir, 'cert.pem'));
  });

  after(async () => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  /** A collector that speaks TLS; `got` resolves with the first line it receives. */
  async function collector() {
    let server;
    const got = new Promise((resolve) => {
      // Nothing sent is an answer too.
      setTimeout(() => resolve(null), 7000).unref();
      server = tls.createServer({ key, cert }, (socket) => {
        let text = '';
        socket.on('data', (chunk) => (text += chunk));
        socket.on('end', () => resolve(text));
        socket.on('error', () => {});
      });
      server.on('tlsClientError', () => {});
    });
    const port = await listen(server);
    return { port, got, close: () => server.close() };
  }

  const send = (dest, message = 'a line') =>
    SiemExporter.sendToDestination({ format: 'rfc5424', ...dest }, message, {});

  it('sends over TLS to a collector whose certificate it trusts, with the length before it', async () => {
    const c = await collector();
    const real = tls.connect;
    const trusted = mock.method(tls, 'connect', (options, done) => real({ ...options, ca: cert }, done));
    try {
      // Counted in bytes, as RFC 5425 has it; syslog-ng drops a record without it.
      await send({ protocol: 'tls', endpoint: `127.0.0.1:${c.port}` }, 'è a line');
      assert.strictEqual(await c.got, '9 è a line');
    } finally {
      trusted.mock.restore();
      c.close();
    }
  });

  it('ends a JSON line with a newline over TLS too', async () => {
    const c = await collector();
    const real = tls.connect;
    const trusted = mock.method(tls, 'connect', (options, done) => real({ ...options, ca: cert }, done));
    try {
      await send({ protocol: 'tls', format: 'json_nd', endpoint: `127.0.0.1:${c.port}` }, '{}');
      assert.strictEqual(await c.got, '{}\n');
    } finally {
      trusted.mock.restore();
      c.close();
    }
  });

  it('sends nothing to a collector whose certificate it cannot check', async () => {
    const c = await collector();
    try {
      await assert.rejects(send({ protocol: 'tls', endpoint: `127.0.0.1:${c.port}` }), /self.signed certificate/);
    } finally {
      c.close();
    }
  });

  it('gives up after five seconds on a collector that does not answer', async () => {
    const sockets = [];
    const silent = net.createServer((socket) => sockets.push(socket));
    const port = await listen(silent);
    const started = Date.now();
    try {
      await assert.rejects(send({ protocol: 'tls', endpoint: `127.0.0.1:${port}` }), /timed out/);
      assert.ok(Date.now() - started < 7000);
    } finally {
      sockets.forEach((s) => s.destroy());
      silent.close();
    }
  });

  it('throws on a protocol or a format it does not know', async () => {
    await assert.rejects(send({ protocol: 'smtp', endpoint: '127.0.0.1:1' }), /protocol/);
    await assert.rejects(send({ protocol: 'udp', endpoint: '127.0.0.1:1', format: 'json' }), /format/);
  });

  it('sends an entry in every format without its place in the chain', async () => {
    const got = [];
    const server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (chunk) => (text += chunk));
      req.on('end', () => {
        got.push(text);
        res.end();
      });
    });
    const port = await listen(server);
    const formats = Object.keys(FORMATS);
    try {
      for (const format of formats)
        await dbHelper.pool.query(
          "INSERT INTO audit_siem_destinations (id, name, protocol, endpoint, format) VALUES ($1, $1, 'webhook', $2, $1)",
          [format, `http://127.0.0.1:${port}/`]
        );
      await SiemExporter.forwardEvent({
        id: '918273',
        sequence_num: '645342',
        prev_hash: 'a1'.repeat(32),
        entry_hash: 'b2'.repeat(32),
        hmac_key_id: 'key-of-the-chain',
        event_type: 'USER_LOGIN',
        severity: 'info',
        actor_username: 'ada',
        message: 'signed in',
        created_at: new Date(),
        metadata_json: { way: 'password' }
      });
      assert.strictEqual(got.length, formats.length);
      for (const text of got) {
        assert.match(text, /signed in/);
        assert.doesNotMatch(text, /918273|645342|a1a1|b2b2|key-of-the-chain|sequence|hash|seq=|externalId/);
      }
    } finally {
      server.close();
      await dbHelper.pool.query('DELETE FROM audit_siem_destinations');
    }
  });

  it('refuses them with 400 when a destination is added or changed', async () => {
    const as = { Authorization: `Bearer ${admin}` };
    const body = { name: 'c', protocol: 'tls', endpoint: 'collector.example:6514', password };
    for (const bad of [{ protocol: 'smtp' }, { format: 'json' }, { format: 'syslog' }]) {
      const res = await request(app)
        .post('/api/audit/siem')
        .set(as)
        .send({ ...body, ...bad });
      assert.strictEqual(res.status, 400, JSON.stringify(bad));
    }
    const made = await request(app).post('/api/audit/siem').set(as).send(body);
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    for (const bad of [{ protocol: 'smtp' }, { format: 'json' }, { protocol: null }]) {
      const res = await request(app)
        .put(`/api/audit/siem/${made.body.destination.id}`)
        .set(as)
        .send({ ...bad, password });
      assert.strictEqual(res.status, 400, JSON.stringify(bad));
    }
  });

  it('refuses an address it could never send to', async () => {
    const as = { Authorization: `Bearer ${admin}` };
    const add = (protocol, endpoint) =>
      request(app)
        .post('/api/audit/siem')
        .set(as)
        .send({ id: `s-${protocol}-${endpoint}`, name: 'a', protocol, endpoint, password });
    for (const [protocol, endpoint] of [
      ['udp', 'fd00::5:514'],
      ['tcp', '[collector]:514'],
      ['tls', 'https://collector.example'],
      ['tcp', 'collector.example:99999'],
      ['webhook', 'collector.example:514']
    ]) {
      const res = await add(protocol, endpoint);
      assert.deepStrictEqual([res.status, res.body.code], [400, 'unreadable_address'], endpoint);
    }
    for (const [protocol, endpoint] of [
      ['udp', '[fd00::5]:514'],
      ['tcp', 'collector.example'],
      ['webhook', 'https://collector.example/in']
    ]) {
      assert.strictEqual((await add(protocol, endpoint)).status, 201, endpoint);
    }
    const change = (body) =>
      request(app)
        .put('/api/audit/siem/s-tcp-collector.example')
        .set(as)
        .send({ ...body, password });
    assert.strictEqual((await change({ protocol: 'webhook' })).status, 400);
    assert.strictEqual((await change({ name: 'b', enabled: false })).status, 200);
  });
});
