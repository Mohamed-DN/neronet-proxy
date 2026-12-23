const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');

describe('ACL port ranges mean the same everywhere', () => {
  let db, app, token;
  const org = 'org-ports';
  const [A, B] = ['100.64.20.1', '100.64.20.2'];
  const post = (p, body, m = 'post') =>
    request(app)[m](`/api/acl${p}`).set('Authorization', `Bearer ${token}`).send(body);
  const rule = (o) => ({
    source_cidr: `${A}/32`,
    destination_cidr: `${B}/32`,
    protocol: 'TCP',
    action: 'ACCEPT',
    ...o
  });
  const wipe = () => db.pool.query('DELETE FROM acl_rules');
  const inbound = async () => (await AclEngine.compilePolicyFor('n-b')).inbound_rules;

  before(async () => {
    db = await setupTestDatabase();
    app = createApp();
    await db.pool.query(`INSERT INTO organizations (id,name,slug,default_policy) VALUES ($1,'P','ports','open')`, [
      org
    ]);
    await db.pool.query(
      `INSERT INTO users (id,username,email,password_hash,role,organization_id) VALUES ('u-p','u-p','p@x.local','x','super-admin',$1)`,
      [org]
    );
    await db.pool.query(
      `INSERT INTO nodes (id,organization_id,user_id,name,overlay_ipv4,overlay_ipv6,public_key,role,is_healthy,is_quarantined) VALUES
       ('n-a',$1,'u-p','a',$2,'fd00::a','kA','CLIENT_ORIGIN',TRUE,FALSE),('n-b',$1,'u-p','b',$3,'fd00::b','kB','CLIENT_ORIGIN',TRUE,FALSE)`,
      [org, A, B]
    );
    token = await issueConsoleTestToken({
      sub: 'u-p',
      id: 'u-p',
      username: 'u-p',
      role: 'super-admin',
      organization_id: org
    });
  });
  after(() => db.cleanup?.());

  it('refuses an inverted or malformed range on create, update and preview', async () => {
    await wipe();
    for (const p of [
      { port_start: 443, port_end: 0 },
      { port_start: 0, port_end: 0 },
      { port_start: 0, port_end: 70000 },
      { port_start: '', port_end: 5 },
      { port_start: 1.5, port_end: 5 },
      { port_start: -1, port_end: 5 },
      { port_start: [1], port_end: 5 }
    ]) {
      assert.strictEqual((await post('/rules', rule(p))).status, 400, JSON.stringify(p));
      assert.strictEqual((await post('/preview', { node_id: 'n-b', candidate_rule: rule(p) })).status, 400);
    }
    const id = (await post('/rules', rule({ port_start: 443, port_end: 443, organization_id: org }))).body.rule.id;
    assert.strictEqual((await post(`/rules/${id}`, { port_end: 0 }, 'put')).status, 400);
    assert.deepStrictEqual((await inbound())[0].port_ranges, [{ start: 443, end: 443 }]);
  });

  it('keeps an absent bound open and lets an old inverted rule be disabled', async () => {
    await wipe();
    assert.strictEqual((await post('/rules', rule({ organization_id: org }))).status, 201);
    assert.deepStrictEqual((await inbound())[0].port_ranges, [{ start: 0, end: 65535 }]);
    await wipe();
    await db.pool.query(
      `INSERT INTO acl_rules (id,source_cidr,destination_cidr,protocol,port_start,port_end,action,organization_id) VALUES ('old',$1,$2,'TCP',443,80,'ACCEPT',$3)`,
      [`${A}/32`, `${B}/32`, org]
    );
    assert.deepStrictEqual((await inbound())[0].port_ranges, [{ start: 443, end: 80 }]);
    assert.strictEqual((await post('/rules/old', { enabled: false }, 'put')).status, 200);
  });

  it('migration 064 makes every stored range explicit, once, and makes nodes re-fetch', async () => {
    await wipe();
    const sql = fs.readFileSync(path.join(__dirname, '../db/migrations/064_acl_port_ranges.sql'), 'utf8');
    const epochs = async () =>
      (
        await db.pool.query("SELECT epoch::int e FROM mesh_epochs WHERE name IN ('acl','netmap') ORDER BY name")
      ).rows.map((r) => r.e);
    const cases = [
      ['ACCEPT', 0, 0, 0, 65535],
      ['DROP', 0, 0, 0, 65535],
      ['ACCEPT', 443, 0, 443, 443],
      ['DROP', 443, 0, 443, 65535],
      ['ACCEPT', 1, 70000, 1, 65535],
      ['ACCEPT', -5, 80, 0, 80],
      ['ACCEPT', 70000, 70001, 65535, 1],
      ['DROP', 5, -1, 65535, 1],
      ['ACCEPT', 80, 443, 80, 443],
      ['ACCEPT', 443, 80, 443, 80],
      ['ACCEPT', 0, 65535, 0, 65535]
    ];
    await db.pool.query('ALTER TABLE acl_rules DROP CONSTRAINT acl_rules_ports_check');
    const start = await epochs();
    for (const [i, [action, s, e]] of cases.entries())
      await db.pool.query(
        `INSERT INTO acl_rules (id,source_cidr,destination_cidr,protocol,port_start,port_end,action,organization_id) VALUES ($1,$2,$3,'TCP',$4,$5,$6,$7)`,
        [`c${String(i).padStart(2, '0')}`, `${A}/32`, `${B}/32`, s, e, action, org]
      );
    await db.pool.query(sql);
    const stored = async () =>
      (await db.pool.query('SELECT port_start s, port_end e FROM acl_rules ORDER BY id')).rows.map((r) => [r.s, r.e]);
    assert.deepStrictEqual(
      await stored(),
      cases.map((c) => [c[3], c[4]])
    );
    assert.deepStrictEqual(
      await epochs(),
      start.map((e) => e + 1)
    );
    await db.pool.query(sql);
    assert.deepStrictEqual(
      await stored(),
      cases.map((c) => [c[3], c[4]])
    );
    assert.deepStrictEqual(
      await epochs(),
      start.map((e) => e + 1)
    );
    await assert.rejects(db.pool.query('UPDATE acl_rules SET port_end = 0'), /acl_rules_ports_check/);
    for (const r of await inbound())
      for (const p of r.port_ranges) assert.ok(p.start >= 0 && p.end >= 1 && p.start <= 65535 && p.end <= 65535);
  });
});
