// Where hidden groups meet the rest of an account and of the server (ADR 0098).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken, openHidden } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const DuressService = require('../services/DuressService');
const { settleAuditWrites } = require('../utils/audit');

const ORG = 'org-edges';
const PASSWORD = 'Ordinary-Pass-1!';

describe('hidden groups and the rest', () => {
  let db;
  let pool;
  let app;
  const as = {};

  async function person(id, role, { platform = 'user', opened = false } = {}) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ($1::varchar, $1::varchar, $1::varchar || '@example.test', $2, $3, $4)`,
      [id, await bcrypt.hash(PASSWORD, 4), platform, ORG]
    );
    await join(id, role);
    as[id] = await issueConsoleTestToken({
      id,
      username: id,
      role: platform,
      organization_id: ORG,
      compartment_access: opened ? 'root' : 'standard'
    });
  }
  const join = (id, role) =>
    pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `m-${crypto.randomUUID().slice(0, 8)}`,
      id,
      ORG,
      role
    ]);
  const hide = (id) =>
    pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1::varchar, $2, $1::varchar, $1::varchar, '10.90.0.0/24', TRUE)`,
      [id, ORG]
    );
  const device = (id, group, owner, n) =>
    pool.query(
      `INSERT INTO nodes (id, organization_id, compartment_id, user_id, name, public_key, overlay_ipv4, overlay_ipv6)
       VALUES ($1::varchar, $2, $3, $4, $1::varchar, $5, $6, $7)`,
      [id, ORG, group, owner, crypto.randomBytes(32).toString('base64'), `10.90.0.${n}`, `fd00:90::${n}`]
    );
  const call = (who, method, url, body) =>
    request(app)[method](`/api${url}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const openings = async (group) =>
    (await pool.query('SELECT 1 FROM hidden_openings WHERE compartment_id = $1', [group])).rowCount;

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Edges', 'edges')", [ORG]);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
       VALUES ($1, $2, 'Default', 'default', '10.90.1.0/24', FALSE)`,
      [`cmp-${ORG}`, ORG]
    );
    await person('usr-edge-owner', 'owner');
    await person('usr-edge-platform', 'owner', { platform: 'super-admin' });
  });
  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('sends nothing about them to the destinations of the log, and notes who sets those', async () => {
    const got = [];
    const collector = http.createServer((req, res) => {
      let text = '';
      req.on('data', (part) => (text += part));
      req.on('end', () => {
        got.push(text);
        res.end();
      });
    });
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
    try {
      const endpoint = `http://127.0.0.1:${collector.address().port}/in?key=not-for-the-log`;
      const made = await call('usr-edge-platform', 'post', '/audit/siem', {
        name: 'edge',
        protocol: 'webhook',
        endpoint,
        format: 'json_nd',
        password: PASSWORD
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      await settleAuditWrites();
      const { rows } = await pool.query("SELECT * FROM audit_events WHERE event_type = 'SIEM_DESTINATION_CREATE'");
      assert.equal(rows.length, 1);
      assert.ok(!JSON.stringify(rows[0]).includes('not-for-the-log'));

      await hide('cmp-edge-log');
      const { logAuditEvent } = require('../utils/audit');
      logAuditEvent({ eventType: 'NODE_UPDATE', severity: 'info', message: 'plain', organizationId: ORG });
      logAuditEvent({
        eventType: 'COMPARTMENT_UPDATE',
        severity: 'info',
        message: 'about cmp-edge-log',
        organizationId: ORG
      });
      logAuditEvent({ eventType: 'VAULT_UNLOCKED', severity: 'info', message: 'opened', organizationId: ORG });
      await settleAuditWrites();
      const text = got.join('\n');
      assert.match(text, /plain/);
      assert.doesNotMatch(text, /cmp-edge-log|VAULT_UNLOCKED/);
      const gone = await call('usr-edge-platform', 'delete', `/audit/siem/${made.body.destination.id}`, {
        password: PASSWORD
      });
      assert.equal(gone.status, 200);
    } finally {
      collector.close();
    }
  });

  it('empties another password of the account that is the same as the new ordinary one', async () => {
    await person('usr-edge-same', 'member');
    const next = 'Another-Pass-2!';
    await pool.query('UPDATE users SET password_hash_root = $2, password_hash_nuclear_wipe = $3 WHERE id = $1', [
      'usr-edge-same',
      await bcrypt.hash('Opening-Pass-3!', 4),
      await bcrypt.hash(next, 4)
    ]);
    const res = await call('usr-edge-same', 'put', '/users/usr-edge-same', {
      current_password: PASSWORD,
      password: next
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', ['usr-edge-same']);
    assert.equal(rows[0].password_hash_nuclear_wipe, null);
    assert.ok(rows[0].password_hash_root, 'the other one stays');
    assert.ok(rows[0].hidden_place, 'and its place with it');
  });

  it('counts for a person only the devices that this session sees', async () => {
    await hide('cmp-edge-count');
    await person('usr-edge-count', 'member');
    await device('nod-edge-count', 'cmp-edge-count', 'usr-edge-count', 20);
    const count = async () => (await call('usr-edge-count', 'get', '/users/usr-edge-count/quota')).body.used_nodes;
    assert.equal(await count(), 0);
    as['usr-edge-count'] = await issueConsoleTestToken({
      id: 'usr-edge-count',
      username: 'usr-edge-count',
      role: 'user',
      organization_id: ORG,
      compartment_access: 'root'
    });
    assert.equal(await count(), 1);
  });

  it('starts anew for somebody who left the organisation and comes back', async () => {
    await hide('cmp-edge-left');
    await person('usr-edge-left', 'admin', { opened: true });
    assert.equal(await openings('cmp-edge-left'), 1);
    const res = await call('usr-edge-owner', 'delete', `/organizations/${ORG}/members/usr-edge-left`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(await openings('cmp-edge-left'), 0);
  });

  it('does not give what was deleted from a group to whoever hides it next', async () => {
    await hide('cmp-edge-shown');
    await device('nod-edge-shown', 'cmp-edge-shown', 'usr-edge-owner', 30);
    await pool.query("DELETE FROM nodes WHERE id = 'nod-edge-shown'");
    const owner = async () =>
      (await pool.query("SELECT compartment_id FROM hidden_gone WHERE id = 'nod-edge-shown'")).rows[0].compartment_id;
    assert.equal(await owner(), 'cmp-edge-shown');
    await pool.query("UPDATE compartments SET is_hidden = FALSE WHERE id = 'cmp-edge-shown'");
    assert.equal(await owner(), null);
  });

  // Last: it takes every hidden group of the organisation.
  it('tells a page whether its session has the hidden segments open, also after a reload', async () => {
    await person('usr-edge-me', 'admin', { opened: true });
    assert.strictEqual((await call('usr-edge-me', 'get', '/auth/me')).body.user.compartment_access, 'root');
    await person('usr-edge-me2', 'admin');
    assert.strictEqual((await call('usr-edge-me2', 'get', '/auth/me')).body.user.compartment_access, 'standard');
  });

  it('erases the devices that stand in a hidden default group without naming it', async () => {
    await device('nod-edge-default', null, 'usr-edge-owner', 40);
    await pool.query('UPDATE compartments SET is_hidden = TRUE WHERE id = $1', [`cmp-${ORG}`]);
    await openHidden('usr-edge-owner');
    const { rows } = await pool.query("SELECT * FROM users WHERE id = 'usr-edge-owner'");
    await DuressService.wipeHiddenCompartments(rows[0], { via: 'login' });
    assert.equal((await pool.query("SELECT 1 FROM nodes WHERE id = 'nod-edge-default'")).rowCount, 0);
  });
});
