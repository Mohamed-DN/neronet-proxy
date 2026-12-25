// What a SIEM destination can be set to is sent as set, or refused.
const { describe, it, before, after, mock } = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const request = require('supertest');
const config = require('../config/env');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const { SiemExporter } = require('../services/SiemExporter');
const { settleAuditWrites } = require('../utils/audit');

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

describe('SIEM destinations', () => {
  let dbHelper;
  let app;
  let admin;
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

  it('sends over TLS to a collector whose certificate it trusts, one line as over tcp', async () => {
    const c = await collector();
    const real = tls.connect;
    const trusted = mock.method(tls, 'connect', (options, done) => real({ ...options, ca: cert }, done));
    try {
      await send({ protocol: 'tls', endpoint: `127.0.0.1:${c.port}` });
      assert.strictEqual(await c.got, 'a line\n');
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

  it('refuses them with 400 when a destination is added or changed', async () => {
    const as = { Authorization: `Bearer ${admin}` };
    const body = { name: 'c', protocol: 'tls', endpoint: 'collector.example:6514' };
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
      const res = await request(app).put(`/api/audit/siem/${made.body.destination.id}`).set(as).send(bad);
      assert.strictEqual(res.status, 400, JSON.stringify(bad));
    }
  });
});
