// What a rule change would do to the devices, told before it is saved; rules saved together;
// and rules that are switched off, which used to vanish from the console.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const { compare, openRanges, subtract } = require('../services/AclImpact');

const ORG = 'org-impact';
const LAPTOP = '100.64.30.1';
const NAS = '100.64.30.2';
const PHONE = '100.64.30.3';
const MESH = '100.64.0.0/10';
const rule = (source_cidr, destination_cidr, action, priority, extra = {}) => ({
  source_cidr,
  destination_cidr,
  action,
  priority,
  protocol: 'ALL',
  port_start: 0,
  port_end: 65535,
  ...extra
});
const SSH = { protocol: 'TCP', port_start: 22, port_end: 22 };

describe('the effect of an access rule before it is saved', () => {
  let dbHelper;
  let pool;
  let app;
  let admin;
  let reader;

  before(async () => {
    dbHelper = await setupTestDatabase();
    pool = dbHelper.pool;
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'I', 'impact', 'open')`, [
      ORG
    ]);
    for (const [id, role] of [
      ['usr-impact-admin', 'admin'],
      ['usr-impact-auditor', 'auditor']
    ]) {
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $2, 'x', $3, $4)`,
        [id, id, role === 'admin' ? 'admin' : 'user', ORG]
      );
      await pool.query(`INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)`, [
        `mem-${id}`,
        id,
        ORG,
        role
      ]);
    }
    for (const [i, name, ip] of [
      [1, 'laptop', LAPTOP],
      [2, 'nas', NAS],
      [3, 'phone', PHONE]
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy)
         VALUES ($1, $2, 'usr-impact-admin', $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE)`,
        [`node-impact-${i}`, ORG, name, ip, `fd00:30::${i}`, `ImpactKey${i}`]
      );
    }
    const token = (id, role) => issueConsoleTestToken({ sub: id, id, username: id, role, organization_id: ORG });
    admin = { Authorization: `Bearer ${await token('usr-impact-admin', 'admin')}` };
    reader = { Authorization: `Bearer ${await token('usr-impact-auditor', 'user')}` };
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM acl_policy_tests');
    await pool.query('DELETE FROM acl_rules');
    await pool.query(`UPDATE organizations SET default_policy = 'open' WHERE id = $1`, [ORG]);
  });

  after(async () => {
    await settleAuditWrites();
    if (dbHelper) await dbHelper.cleanup();
  });

  const impact = (body, who = admin) => request(app).post('/api/acl/impact').set(who).send(body);
  const pair = (res, from, to) =>
    res.body.changes.find((c) => c.source.name === from && c.destination.name === to) || null;
  const epoch = () => AclEngine.getEpoch('acl');

  it('says that the first rule that allows something cuts every other connection', async () => {
    const before = await epoch();
    const res = await impact({ create: [rule(LAPTOP, NAS, 'ACCEPT', 100, SSH)] });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.strictEqual(res.body.computed, true);
    assert.deepStrictEqual(res.body.summary, {
      pairs: 6,
      losing: 6,
      gaining: 0,
      unchanged: 0,
      reachable_before: 6,
      reachable_after: 1
    });
    assert.strictEqual(pair(res, 'phone', 'nas').after, 'none');
    assert.deepStrictEqual(pair(res, 'laptop', 'nas').still_open, [{ protocol: 'TCP', start: 22, end: 22 }]);
    assert.strictEqual(await epoch(), before, 'asking writes nothing');
    assert.strictEqual((await AclEngine.listRules(ORG)).length, 0);
  });

  it('shows that protecting one device leaves the rest as it was', async () => {
    const plan = [rule(LAPTOP, NAS, 'ACCEPT', 10, SSH), rule(MESH, NAS, 'DROP', 20), rule(MESH, MESH, 'ACCEPT', 60000)];
    const res = await impact({ create: plan });
    assert.strictEqual(res.body.summary.unchanged, 4, 'the others and the protected one reach what they did');
    assert.strictEqual(pair(res, 'nas', 'phone'), null);
    assert.strictEqual(pair(res, 'phone', 'nas').after, 'none');
    assert.strictEqual(pair(res, 'laptop', 'phone'), null);
  });

  it('counts a block only for the connections the blocked device opens', async () => {
    // The filter judges a connection by who opens it: the phone still answers what the NAS opens.
    const everything = await impact({ create: [rule(PHONE, NAS, 'DROP', 10)] });
    assert.strictEqual(everything.body.summary.losing, 1);
    assert.strictEqual(pair(everything, 'phone', 'nas').after, 'none');
    assert.strictEqual(pair(everything, 'nas', 'phone'), null);
    // To cut two devices apart takes a rule for each direction.
    const apart = await impact({ create: [rule(PHONE, NAS, 'DROP', 10), rule(NAS, PHONE, 'DROP', 11)] });
    assert.strictEqual(apart.body.summary.losing, 2);
    assert.strictEqual(pair(apart, 'nas', 'phone').after, 'none');
    // The default block is one-way as well.
    const oneWay = await impact({ create: [rule(LAPTOP, NAS, 'ACCEPT', 10)] });
    assert.strictEqual(pair(oneWay, 'laptop', 'nas'), null);
    assert.strictEqual(pair(oneWay, 'nas', 'laptop').after, 'none');
  });

  it('covers an update, a removal and the default policy', async () => {
    await AclEngine.createRule({ ...rule(PHONE, NAS, 'DROP', 10), id: 'acl-impact-1' }, { organizationId: ORG });
    const removed = await impact({ remove: 'acl-impact-1' });
    assert.deepStrictEqual([removed.body.summary.gaining, removed.body.summary.losing], [1, 0]);
    const disabled = await impact({ update: { id: 'acl-impact-1', enabled: false } });
    assert.strictEqual(disabled.body.summary.gaining, 1);
    const closed = await impact({ default_policy: 'deny' });
    assert.strictEqual(closed.body.summary.reachable_after, 0);
  });

  it('refuses a request it cannot answer, and a role that cannot write rules', async () => {
    for (const body of [
      {},
      { create: [] },
      { create: [rule('nonsense', NAS, 'ACCEPT', 1)] },
      { create: [rule(LAPTOP, NAS, 'ACCEPT', 1, { port_start: 9, port_end: 3 })] },
      { create: [rule(LAPTOP, NAS, 'MAYBE', 1)] },
      { create: [rule(LAPTOP, NAS, 'ACCEPT', 1)], remove: 'x' },
      { default_policy: 'closed' }
    ]) {
      assert.strictEqual((await impact(body)).status, 400, JSON.stringify(body));
    }
    assert.strictEqual((await impact({ remove: 'acl-none' })).status, 404);
    assert.strictEqual((await impact({ default_policy: 'deny' }, reader)).status, 403);
  });

  it('agrees with the simulator on every port boundary of random rule sets', async () => {
    let seed = 7;
    const next = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    const pick = (list) => list[next(list.length)];
    for (let round = 0; round < 60; round++) {
      const rules = Array.from({ length: next(6) }, (_, i) => {
        const start = pick([0, 0, 22, 80, 443]);
        return {
          id: `r${i}`,
          enabled: true,
          ...rule(pick([MESH, LAPTOP, PHONE]), pick([MESH, NAS]), pick(['ACCEPT', 'DROP']), i + 1, {
            protocol: pick(['ALL', 'TCP', 'UDP', 'ICMP']),
            port_start: start,
            port_end: pick([start || 1, 443, 65535])
          })
        };
      }).filter((r) => r.port_end >= r.port_start);
      const defaultPolicy = pick(['open', 'deny']);
      const open = AclEngine.opensByDefault(rules, defaultPolicy);
      for (const protocol of ['TCP', 'UDP', 'ICMP']) {
        const ranges = openRanges(rules, open, LAPTOP, NAS, protocol);
        for (const port of protocol === 'ICMP' ? [0] : [0, 1, 21, 22, 23, 80, 81, 442, 443, 444, 65535]) {
          const { verdict } = await AclEngine.simulatePacket({
            source_ip: LAPTOP,
            destination_ip: NAS,
            protocol,
            port,
            defaultPolicy,
            organizationId: ORG,
            rules
          });
          const inside = ranges.some((r) => port >= r.start && port <= r.end);
          assert.strictEqual(inside, verdict === 'ACCEPT', JSON.stringify({ rules, protocol, port, defaultPolicy }));
        }
      }
    }
  });

  it('subtracts port ranges', () => {
    assert.deepStrictEqual(subtract([{ start: 0, end: 10 }], [{ start: 3, end: 4 }]), [
      { start: 0, end: 2 },
      { start: 5, end: 10 }
    ]);
    assert.deepStrictEqual(subtract([{ start: 5, end: 6 }], [{ start: 0, end: 9 }]), []);
  });

  it('saves several rules as one change, or none of them', async () => {
    const before = Number(await epoch());
    const batch = (rules) => request(app).post('/api/acl/rules/batch').set(admin).send({ rules });
    const saved = await batch([rule(LAPTOP, NAS, 'ACCEPT', 10, SSH), rule(MESH, NAS, 'DROP', 20)]);
    assert.strictEqual(saved.status, 201, JSON.stringify(saved.body));
    assert.strictEqual(saved.body.rules.length, 2);
    assert.strictEqual(saved.body.rules[0].organization_id, ORG);
    assert.strictEqual(Number(await epoch()), before + 1, 'the devices see one change');

    const bad = await batch([rule(LAPTOP, NAS, 'ACCEPT', 30), rule(LAPTOP, 'nonsense', 'ACCEPT', 40)]);
    assert.strictEqual(bad.status, 400);
    assert.strictEqual((await AclEngine.listRules(ORG)).length, 2);

    // The promise is judged against the whole set, not rule by rule.
    await request(app)
      .post('/api/acl/tests')
      .set(admin)
      .send({ source_ip: LAPTOP, destination_ip: NAS, protocol: 'TCP', port: 22, expect: 'ACCEPT' })
      .expect(201);
    const refused = await batch([rule(PHONE, NAS, 'ACCEPT', 3), rule(LAPTOP, NAS, 'DROP', 4)]);
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.error, 'policy_tests_failed');
    assert.strictEqual((await AclEngine.listRules(ORG)).length, 2);
  });

  it('keeps a rule that is switched off in the list, and out of the network', async () => {
    const created = await request(app)
      .post('/api/acl/rules')
      .set(admin)
      .send({ ...rule(PHONE, NAS, 'DROP', 10), enabled: false });
    assert.strictEqual(created.status, 201);
    assert.strictEqual(created.body.rule.enabled, false, 'a rule created switched off used to be in force');
    const listed = await request(app).get('/api/acl/rules').set(admin);
    assert.strictEqual(listed.body.rules.length, 1);
    assert.strictEqual(listed.body.active_count, 0);
    assert.strictEqual(listed.body.policy_is_open, true);
    const policy = await AclEngine.compilePolicyFor('node-impact-2');
    assert.ok(policy.inbound_rules.every((r) => r.action === 'ACCEPT'));
  });

  describe('for the super-admin of the platform', () => {
    const OTHER = 'org-impact-other';
    let root;
    before(async () => {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'O', 'other', 'deny')`, [
        OTHER
      ]);
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ('usr-impact-root', 'impact-root', 'impact-root', 'x', 'super-admin', $1)`,
        [ORG]
      );
      const claims = { sub: 'usr-impact-root', id: 'usr-impact-root', username: 'impact-root', role: 'super-admin' };
      root = { Authorization: `Bearer ${await issueConsoleTestToken({ ...claims, organization_id: ORG })}` };
    });
    const post = (path, body) => request(app).post(`/api/acl/${path}`).set(root).send(body);

    it('keeps the rules in their own organisation unless the whole platform is named', async () => {
      const plan = [rule(LAPTOP, NAS, 'ACCEPT', 10), rule(MESH, NAS, 'DROP', 20), rule(MESH, MESH, 'ACCEPT', 60000)];
      const saved = await post('rules/batch', { rules: plan });
      assert.strictEqual(saved.status, 201, JSON.stringify(saved.body));
      assert.strictEqual((await post('rules', rule(LAPTOP, NAS, 'ACCEPT', 30))).status, 201);
      assert.deepStrictEqual(await AclEngine.listRules(OTHER), [], 'a closed organisation must stay closed');
      assert.strictEqual((await AclEngine.listRules(ORG)).length, 4);

      const named = await post('rules', { ...rule(MESH, MESH, 'DROP', 5), organization_id: null });
      assert.strictEqual(named.body.rule.organization_id, null);
      assert.strictEqual((await AclEngine.listRules(OTHER)).length, 1);
      const mixed = await post('rules/batch', { rules: [plan[0], { ...plan[1], organization_id: OTHER }] });
      assert.strictEqual(mixed.status, 400);
    });

    it('says when a rule reaches further than the devices shown', async () => {
      for (const organization_id of ['', ' ', 0, false, ` ${OTHER} `, 'org-nobody', 'a\0b']) {
        const bad = { ...rule(LAPTOP, NAS, 'DROP', 10), organization_id };
        assert.strictEqual((await post('rules', bad)).status, 400, JSON.stringify(organization_id));
        assert.strictEqual((await post('rules/batch', { rules: [bad] })).status, 400);
        assert.strictEqual((await post('impact', { create: [bad] })).status, 400);
      }
      const own = await post('impact', { create: [rule(LAPTOP, NAS, 'DROP', 10)] });
      assert.strictEqual(own.body.every_organization, false);
      const all = await post('impact', { create: [{ ...rule(LAPTOP, NAS, 'DROP', 10), organization_id: null }] });
      assert.strictEqual(all.body.every_organization, true);
      const elsewhere = await post('impact', { create: [{ ...rule(MESH, MESH, 'DROP', 1), organization_id: OTHER }] });
      assert.strictEqual(elsewhere.body.devices, 0, 'the answer is about the organisation the rule is for');
    });

    it("does not take another organisation's rule for its own", async () => {
      await AclEngine.createRule(rule(MESH, MESH, 'ACCEPT', 10), { organizationId: OTHER });
      const listed = await request(app).get('/api/acl/rules').set(root);
      assert.strictEqual(listed.body.count, 1);
      assert.strictEqual(listed.body.policy_is_open, true);
    });
  });

  it('refuses a rule for ICMP on a port, which no packet would match', async () => {
    const dead = { ...rule(PHONE, NAS, 'DROP', 10), protocol: 'ICMP', port_start: 8080, port_end: 8080 };
    for (const send of [
      request(app).post('/api/acl/rules').set(admin).send(dead),
      request(app)
        .post('/api/acl/rules/batch')
        .set(admin)
        .send({ rules: [dead] }),
      impact({ create: [dead] })
    ]) {
      const res = await send;
      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.code, 'invalid_port_range');
    }
    const tcp = await request(app)
      .post('/api/acl/rules')
      .set(admin)
      .send({ ...dead, protocol: 'TCP' });
    const changed = await request(app).put(`/api/acl/rules/${tcp.body.rule.id}`).set(admin).send({ protocol: 'ICMP' });
    assert.strictEqual(changed.status, 400);
  });

  it('refuses what is not a rule, instead of allowing everything', async () => {
    for (const item of [null, 'x', 7, []]) {
      const batch = await request(app)
        .post('/api/acl/rules/batch')
        .set(admin)
        .send({ rules: [item] });
      assert.strictEqual(batch.status, 400, JSON.stringify(item));
      assert.strictEqual((await impact({ create: [item] })).status, 400, JSON.stringify(item));
    }
    assert.strictEqual((await request(app).post('/api/acl/rules').set(admin).send([])).status, 400);
    assert.deepStrictEqual(await AclEngine.listRules(ORG), []);
  });

  it('refuses an order number that the check and the save would read differently', async () => {
    const id = await AclEngine.createRule(rule(PHONE, NAS, 'DROP', 200), { organizationId: ORG });
    const put = (body) => request(app).put(`/api/acl/rules/${id}`).set(admin).send(body);
    for (const priority of [0, -1, 1.5, 70000, 'first', null]) {
      for (const res of [await put({ priority }), await impact({ update: { id, priority } })]) {
        assert.strictEqual(res.status, 400, `priority ${priority}`);
        assert.strictEqual(res.body.code, 'invalid_priority');
      }
    }
    assert.strictEqual((await impact({ create: [rule(PHONE, NAS, 'DROP', 0)] })).status, 400);
    assert.strictEqual((await put({ priority: 1 })).body.rule.priority, 1);
  });

  it('judges an older rule by the zero it holds, not as if it had no number', async () => {
    await AclEngine.createRule(rule(PHONE, NAS, 'ACCEPT', 50), { organizationId: ORG });
    const id = await AclEngine.createRule(rule(LAPTOP, NAS, 'DROP', 200), { organizationId: ORG });
    await pool.query('UPDATE acl_rules SET priority = 0 WHERE id = $1', [id]);
    const phone = PHONE.split('/')[0];
    const wanted = { source_ip: phone, destination_ip: NAS.split('/')[0], protocol: 'TCP', port: 22, expect: 'ACCEPT' };
    const test = await request(app).post('/api/acl/tests').set(admin).send(wanted);
    assert.strictEqual(test.status, 201, JSON.stringify(test.body));
    try {
      const put = await request(app).put(`/api/acl/rules/${id}`).set(admin).send({ source_cidr: PHONE });
      assert.strictEqual(put.status, 409, JSON.stringify(put.body));
    } finally {
      await pool.query('DELETE FROM acl_policy_tests');
    }
  });

  it('refuses a field that is not text, which would be checked as one rule and stored as another', async () => {
    const id = await AclEngine.createRule(rule(PHONE, NAS, 'DROP', 10), { organizationId: ORG });
    for (const key of ['source_cidr', 'destination_cidr', 'protocol', 'action', 'description']) {
      for (const value of [[PHONE], false, 0, 7, {}, 'a\0b']) {
        const put = await request(app)
          .put(`/api/acl/rules/${id}`)
          .set(admin)
          .send({ [key]: value });
        assert.strictEqual(put.status, 400, `PUT ${key} ${JSON.stringify(value)}`);
        const post = await request(app)
          .post('/api/acl/rules')
          .set(admin)
          .send({ ...rule(PHONE, NAS, 'DROP', 10), [key]: value });
        assert.strictEqual(post.status, 400, `POST ${key} ${JSON.stringify(value)}`);
      }
    }
    assert.strictEqual((await AclEngine.listRules(ORG)).length, 1);
  });

  it('refuses to empty a field of a rule', async () => {
    const id = await AclEngine.createRule(rule(PHONE, NAS, 'DROP', 10), { organizationId: ORG });
    for (const key of ['action', 'protocol', 'source_cidr', 'destination_cidr', 'description']) {
      for (const value of key === 'description' ? [null] : [null, '']) {
        const put = await request(app)
          .put(`/api/acl/rules/${id}`)
          .set(admin)
          .send({ [key]: value });
        assert.strictEqual(put.status, 400, key);
      }
    }
  });

  it('previews a rule that is switched on again with the age it has', async () => {
    const old = await AclEngine.createRule(
      { ...rule(PHONE, NAS, 'DROP', 100), enabled: false },
      { organizationId: ORG }
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await AclEngine.createRule(rule(PHONE, NAS, 'ACCEPT', 100), { organizationId: ORG });
    const again = { ...rule(PHONE, NAS, 'DROP', 100), id: old, enabled: true };
    const preview = await AclEngine.compilePreview('node-impact-2', again);
    await AclEngine.updateRule(old, { enabled: true });
    const saved = await AclEngine.compilePolicyFor('node-impact-2');
    const verdicts = (policy) => [...policy.inbound_rules, ...policy.outbound_rules].map((entry) => entry.action);
    assert.deepStrictEqual(verdicts(preview), verdicts(saved));
  });

  it('lets an older rule that matches nothing be switched off, and not back on', async () => {
    const id = await AclEngine.createRule(rule(PHONE, NAS, 'DROP', 10, SSH), { organizationId: ORG });
    await pool.query("UPDATE acl_rules SET protocol = 'ICMP' WHERE id = $1", [id]);
    const put = (body) => request(app).put(`/api/acl/rules/${id}`).set(admin).send(body);
    assert.strictEqual((await put({ enabled: false })).status, 200);
    assert.strictEqual((await put({ enabled: true })).status, 400);
    assert.strictEqual((await impact({ update: { id, enabled: true } })).status, 400);
  });

  it('judges rules of one priority by age, as it said it would', async () => {
    for (let i = 0; i < 6; i++) {
      await pool.query('DELETE FROM acl_rules');
      const first = await AclEngine.createRule(rule(MESH, MESH, 'ACCEPT', 100), { organizationId: ORG });
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.strictEqual((await impact({ create: [rule(PHONE, NAS, 'DROP', 100)] })).body.summary.losing, 0);
      await AclEngine.createRule(rule(PHONE, NAS, 'DROP', 100), { organizationId: ORG });
      assert.strictEqual((await AclEngine.listRules(ORG))[0].id, first);
    }
  });

  it('answers for two hundred devices without holding up the rest of the server', async () => {
    await pool.query(
      `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy)
       SELECT 'node-many-' || i, $1, 'usr-impact-admin', 'many-' || i, '100.64.40.' || i, 'fd00:40::' || i, 'Many' || i, 'CLIENT_ORIGIN', TRUE
         FROM generate_series(1, 197) i`,
      [ORG]
    );
    try {
      const at = (i) => `100.64.40.${1 + (i % 197)}/32`;
      for (let i = 0; i < 200; i++) {
        await AclEngine.createRule(rule(at(i), at(i * 7 + 3), i % 3 ? 'ACCEPT' : 'DROP', 100 + i), {
          organizationId: ORG
        });
      }
      let longest = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
      }, 5);
      const res = await impact({ create: [rule(PHONE, NAS, 'DROP', 10)] });
      clearInterval(timer);
      assert.strictEqual(res.body.devices, 200);
      assert.ok(longest < 500, `nothing else was served for ${Math.round(longest)} ms`);

      // Many services for the whole mesh cut the ports into pieces, and a rule for each pair
      // tells every device apart: together they kept this process busy for twenty seconds.
      await pool.query('DELETE FROM acl_rules');
      for (let i = 0; i < 100; i++) {
        const service = { protocol: 'TCP', port_start: 1000 + 2 * i, port_end: 1000 + 2 * i };
        await AclEngine.createRule(rule(MESH, MESH, 'ACCEPT', 100, service), { organizationId: ORG });
        await AclEngine.createRule(rule(at(i), at(i + 100), 'ACCEPT', 200), { organizationId: ORG });
      }
      const started = performance.now();
      const many = await impact({ create: [rule(PHONE, NAS, 'DROP', 10)] });
      const took = performance.now() - started;
      assert.strictEqual(many.body.computed, true);
      assert.ok(took < 4000, `took ${Math.round(took)} ms`);

      const side = { rules: await AclEngine.listRules(ORG), defaultPolicy: 'open' };
      const hurried = await compare({ organizationId: ORG, before: side, after: side, budgetMs: 1 });
      assert.strictEqual(hurried.reason, 'too_complex');
    } finally {
      await pool.query("DELETE FROM nodes WHERE id LIKE 'node-many-%'");
    }
  });
});
