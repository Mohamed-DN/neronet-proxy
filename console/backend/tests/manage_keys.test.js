// Management keys (ADR 0108): who is connected and how, what a signature covers, what a key reads, what it can only prepare,
// what whoever approves is shown, and every way it ends.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { managementProgram } = require('./helpers/managementProgram');
const { settleAuditWrites } = require('../utils/audit');
const { closeValkey } = require('../db/valkey');
const { createApp } = require('../server');
const AlertService = require('../services/AlertService');
const ManageAnswers = require('../services/ManageAnswers');
const ManagePlans = require('../services/ManagePlans');
const ManageSignature = require('../services/ManageSignature');
const StandInState = require('../services/StandInState');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');

const ORG = 'org-mgk';
const OTHER = 'org-mgk-other';
const PASSWORD = 'Correct horse battery 1';
const WRITE = { services: 'write', devices: 'write', groups: 'write' };
const READ = { users: 'read', alerts: 'read', rules: 'read', log: 'read' };

describe('management keys', () => {
  let db;
  let pool;
  let app;
  const as = {};

  async function person(name, org, role, platformRole = 'user') {
    const id = `usr-mgk-${name}`;
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $3, $4, $5)`,
      [id, `mgk-${name}`, await bcrypt.hash(PASSWORD, 4), platformRole, org]
    );
    await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
      `mem-${id}`,
      id,
      org,
      role
    ]);
    const claims = { sub: id, id, username: `mgk-${name}`, role: platformRole, organization_id: org };
    as[name] = { Authorization: `Bearer ${await issueConsoleTestToken(claims)}` };
  }

  const device = (name, n, { org = ORG, owner = 'usr-mgk-admin', compartment = null } = {}) =>
    pool.query(
      `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, user_id, compartment_id,
                          last_heartbeat, lan_networks, node_capabilities)
       VALUES ($1, $2, $3, $4, $5, $1, 'CLIENT_ORIGIN', $6, $7, NOW(), '{192.168.7.0/24}', '{lan-share-v1}')`,
      [`node-mgk-${name}`, org, name, `100.64.87.${n}`, `fd00:87::${n}`, owner, compartment]
    );

  const console_ = (method, path, body, who = 'admin') => request(app)[method](path).set(as[who]).send(body);
  const plans = async () => (await console_('get', '/api/manage-keys/plans')).body.plans;
  const approve = (plan, who = 'admin', mark = plan.mark) =>
    console_('post', `/api/manage-keys/plans/${plan.id}/approve`, { mark }, who);
  const act = () => crypto.randomUUID();
  const services = async () =>
    (
      await pool.query(
        'SELECT name, lan_host, lan_port, node_id FROM services WHERE organization_id = $1 ORDER BY name',
        [ORG]
      )
    ).rows;

  /** A program that an administrator connected. */
  async function connected({ can = { ...WRITE, ...READ }, days = 90, name = 'Automation', who = 'admin' } = {}) {
    const program = await managementProgram(app).meet();
    const { body: asked } = await program.ask();
    const made = await console_(
      'post',
      '/api/manage-keys',
      { name, can, days, code: asked.code, fingerprint: program.fingerprint, current_password: PASSWORD },
      who
    );
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    program.id = made.body.key.id;
    return program;
  }

  const prepare = (program, ...steps) => program.post('plans', { act_id: act(), steps });
  const PHOTOS = {
    do: 'service.create',
    node_id: 'node-mgk-NAS',
    name: 'Photos',
    kind: 'web',
    lan_host: '192.168.7.20',
    lan_port: 2283
  };
  const toAnna = { subject: 'user', id: 'usr-mgk-anna', minutes: null };

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $1, $1, 'open')`, [org]);
    }
    await person('owner', ORG, 'owner');
    await person('admin', ORG, 'admin');
    await person('anna', ORG, 'member');
    await person('bruno', ORG, 'member');
    await person('stranger', OTHER, 'admin');
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-mgk-hidden', $1, 'hidden', 'hidden', TRUE)`,
      [ORG]
    );
    await device('NAS', 1);
    await device('Desk', 2);
    await device('Phone', 3, { owner: 'usr-mgk-anna' });
    await device('Secret', 4, { compartment: 'cmp-mgk-hidden' });
    await device('Foreign', 5, { org: OTHER, owner: 'usr-mgk-stranger' });
  });

  after(async () => {
    await settleAuditWrites();
    await closeValkey();
    await db.cleanup();
  });

  beforeEach(async () => {
    for (const table of [
      'manage_keys',
      'manage_asks',
      'manage_renames',
      'services',
      'access_groups',
      'acl_policy_tests'
    ]) {
      await pool.query(`DELETE FROM ${table}`);
    }
    await pool.query("UPDATE nodes SET name = replace(id, 'node-mgk-', '') WHERE id LIKE 'node-mgk-%'");
  });

  describe('being connected', () => {
    it('shows the same four words on both sides, and the address that asked', async () => {
      const program = await managementProgram(app).meet();
      const asked = await program.ask('nero.ps1 on \u202eDESK');
      assert.strictEqual(asked.status, 201);
      assert.match(asked.body.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      const look = await console_('post', '/api/manage-keys/look', {
        code: asked.body.code.toLowerCase().replace('-', ' ')
      });
      assert.strictEqual(look.status, 200);
      assert.deepStrictEqual(look.body.program.words, asked.body.words);
      assert.strictEqual(new Set(asked.body.words).size, 4);
      assert.strictEqual(look.body.program.program, 'nero.ps1 on DESK');
      assert.ok(look.body.program.from);
      assert.strictEqual((await program.get('me')).status, 401);
    });

    it('is for administrators, with their password, and once', async () => {
      const program = await managementProgram(app).meet();
      const { body: asked } = await program.ask();
      const wanted = { name: 'Automation', can: READ, code: asked.code, fingerprint: program.fingerprint };
      const make = (more, who) => console_('post', '/api/manage-keys', { ...wanted, ...more }, who);
      assert.strictEqual((await make({ current_password: PASSWORD }, 'anna')).status, 403);
      assert.strictEqual((await make({})).body.code, 'own_password_needed');
      assert.strictEqual((await make({ current_password: 'wrong' })).body.code, 'own_password_wrong');
      assert.strictEqual((await make({ current_password: PASSWORD, name: 'NeroNet' })).body.code, 'invalid_name');
      for (const can of [{}, { users: 'write' }, { passwords: 'read' }, { __proto__x: 'read' }, ['services']]) {
        assert.strictEqual((await make({ current_password: PASSWORD, can })).status, 400, JSON.stringify(can));
      }
      const other = 'a'.repeat(64);
      assert.strictEqual((await make({ current_password: PASSWORD, fingerprint: other })).body.code, 'another_program');
      assert.strictEqual((await make({ current_password: PASSWORD })).status, 201);
      assert.strictEqual((await make({ current_password: PASSWORD })).body.code, 'no_such_code');
      const me = await program.get('me');
      assert.deepStrictEqual([me.body.name, me.body.can, me.body.words], ['Automation', READ, asked.words]);
      assert.strictEqual((await program.ask()).body.code, 'key_known');
    });

    it('shows nothing of keys and lists to a member or an auditor', async () => {
      const program = await connected();
      await prepare(program, PHOTOS);
      const [plan] = await plans();
      for (const [method, path] of [
        ['get', ''],
        ['get', '/plans'],
        ['post', '/look'],
        ['post', `/plans/${plan.id}/reject`],
        ['post', `/${program.id}/keep`],
        ['delete', `/${program.id}`]
      ]) {
        assert.strictEqual((await console_(method, `/api/manage-keys${path}`, {}, 'anna')).status, 403, path);
        const other = await console_(method, `/api/manage-keys${path}`, {}, 'stranger');
        assert.ok(other.status === 404 || !/Automation|Photos/.test(JSON.stringify(other.body)), path);
      }
      assert.strictEqual((await program.get('me')).status, 200);
    });

    it('nobody asks with the key of somebody else, and a code is over after ten minutes', async () => {
      const [one, two] = [await managementProgram(app).meet(), await managementProgram(app).meet()];
      assert.strictEqual((await one.post('asks', { public_key: two.publicKey, program: 'x' })).status, 401);
      const { body } = await one.ask();
      await pool.query("UPDATE manage_asks SET ends_at = NOW() - INTERVAL '1 second'");
      assert.strictEqual((await console_('post', '/api/manage-keys/look', { code: body.code })).status, 404);
      for (const code of ['', null, 'ABCDEFG', { a: 1 }]) {
        assert.strictEqual((await console_('post', '/api/manage-keys/look', { code })).status, 404);
      }
    });

    it('stops at five that wait from one address', async () => {
      for (let n = 0; n < 5; n++) assert.strictEqual((await (await managementProgram(app).meet()).ask()).status, 201);
      assert.strictEqual((await (await managementProgram(app).meet()).ask()).body.code, 'too_many_waiting');
    });
  });

  describe('the signature', () => {
    it('is refused with one answer when anything in it is not as signed', async () => {
      const program = await connected();
      const path = '/api/manage/v1/services';
      const good = () => program.signed('GET', path);
      const spoil = {
        method: { ...good(), method: 'DELETE' },
        path: { ...good(), path: '/api/manage/v1/devices' },
        query: { ...good(), path: `${path}?a=1` },
        server: program.signed('GET', path, undefined, { server: 'nns-somebody-else' }),
        life: program.signed('GET', path, undefined, { lasts: 61 }),
        backwards: program.signed('GET', path, undefined, { lasts: 0 }),
        encoded: program.signed('GET', '/api/manage/v1/%73ervices'),
        slash: program.signed('GET', '/api/manage/v1//services'),
        up: program.signed('GET', '/api/manage/v1/x/../services'),
        unknown: (await managementProgram(app).meet()).signed('GET', path)
      };
      for (const [name, value] of Object.entries({
        algorithm: ['ecdsa-p256-sha256', 'hmac-sha256'],
        tag: ['neronet-manage-v1', 'other'],
        order: ['"@method" "@path"', '"@path" "@method"'],
        less: [' "content-digest"', '']
      })) {
        const one = good();
        one.headers['Signature-Input'] = one.headers['Signature-Input'].replace(...value);
        spoil[name] = one;
      }
      const other = program.signed('POST', '/api/manage/v1/plans', { act_id: act(), steps: [PHOTOS] });
      spoil.body = { ...other, text: other.text.replace('192.168.7.20', '192.168.7.99') };
      for (const [name, one] of Object.entries(spoil)) {
        const answer = await program.send(one);
        assert.strictEqual(answer.status, 401, name);
        assert.deepStrictEqual(answer.body, { error: 'this key does not work', code: 'key_refused' }, name);
      }
      assert.strictEqual((await program.send(good())).status, 200);
    });

    it('is taken once, and tells a wrong clock only to who has the key', async () => {
      const program = await connected();
      const one = program.signed('GET', '/api/manage/v1/services');
      assert.strictEqual((await program.send(one)).status, 200);
      assert.strictEqual((await program.send(one)).status, 401);
      const late = (who, at) => who.send(who.signed('GET', '/api/manage/v1/me', undefined, { at }));
      for (const off of [-300, 300]) {
        assert.strictEqual((await late(program, Date.now() / 1000 + off)).body.code, 'clock_differs');
        const unknown = await managementProgram(app).meet();
        assert.strictEqual((await late(unknown, Date.now() / 1000 + off)).body.code, 'key_refused');
      }
    });

    it('is refused beside what only a browser or a person sends, and with a header twice', async () => {
      const program = await connected();
      for (const more of [
        { Cookie: 'a=b' },
        { Origin: 'https://example.com' },
        { 'Sec-Fetch-Site': 'same-origin' },
        as.admin,
        { Signature: ['neronet=:x:', 'neronet=:y:'] }
      ]) {
        const one = program.signed('GET', '/api/manage/v1/services');
        Object.assign(one.headers, more);
        assert.strictEqual((await program.send(one)).status, 401, Object.keys(more)[0]);
      }
    });

    it('reads no body that two readers could read in two ways', () => {
      const read = (text) => ManageSignature.objectOf(Buffer.from(text));
      assert.deepStrictEqual(read('{"a":{"b":[{"c":1},{"c":"d\\":"}]},"e:":"\\"f\\":"}'), {
        a: { b: [{ c: 1 }, { c: 'd":' }] },
        'e:': '"f":'
      });
      for (const text of ['{"a":1,"a":2}', '{"a":{"b":1,"\\u0062":2}}', '[1]', 'null', '', '{"a":1}x']) {
        assert.throws(() => read(text), { code: 'invalid_request' }, text);
      }
      assert.throws(() => ManageSignature.objectOf(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])));
    });

    it('is not even looked at from outside, over http, or anywhere else in the console', async () => {
      const program = await connected();
      const from = async (headers) => {
        const one = program.signed('GET', '/api/manage/v1/services');
        Object.assign(one.headers, headers);
        return (await program.send(one)).status;
      };
      assert.strictEqual(await from({ 'X-Forwarded-For': '192.168.7.9' }), 200);
      assert.strictEqual(await from({ 'X-Forwarded-For': '203.0.113.9, 192.168.7.9' }), 404);
      assert.strictEqual(await from({ 'X-Forwarded-For': '192.168.7.9', 'CF-Connecting-IP': '203.0.113.9' }), 404);
      assert.strictEqual(await from({ 'X-Forwarded-For': '192.168.7.9', Forwarded: 'for=203.0.113.9' }), 404);
      assert.strictEqual(await from({ 'X-Forwarded-Proto': 'http' }), 403);
      for (const path of ['/api/services', '/api/manage-keys', '/api/users', '/api/connect/v1/devices']) {
        assert.strictEqual((await program.send(program.signed('GET', path))).status, 401, path);
      }
    });
  });

  describe('reading', () => {
    it('gives only the areas of the key, and nothing of a hidden place', async () => {
      await pool.query(
        `INSERT INTO services (id, organization_id, node_id, name, kind, protocol, port) VALUES
           ('svc-mgk-a', $1, 'node-mgk-NAS', 'Files', 'web', 'TCP', 80), ('svc-mgk-h', $1, 'node-mgk-Secret', 'Vault', 'web', 'TCP', 80)`,
        [ORG]
      );
      await pool.query(
        `INSERT INTO service_grants (id, service_id, subject, node_id) VALUES ('sgr-mgk-h', 'svc-mgk-a', 'device', 'node-mgk-Secret')`
      );
      const program = await connected({ can: { ...WRITE, ...READ } });
      const all = {};
      for (const area of [...Object.keys(WRITE), ...Object.keys(READ)]) {
        const answer = await program.get(area);
        assert.strictEqual(answer.status, 200, area);
        all[area] = answer.body[area];
      }
      const text = JSON.stringify(all);
      for (const secret of ['Secret', 'Vault', 'svc-mgk-h', 'node-mgk-Secret', 'hidden', 'Foreign', 'password', '$2']) {
        assert.ok(!text.includes(secret), secret);
      }
      assert.deepStrictEqual(
        all.devices.map((d) => d.name),
        ['Desk', 'NAS', 'Phone']
      );
      assert.deepStrictEqual(Object.keys(all.log[0]), ['at', 'kind', 'actor']);

      const little = await connected({ can: { devices: 'read' }, name: 'Little' });
      assert.strictEqual((await little.get('services')).body.code, 'not_for_this_key');
      assert.strictEqual((await little.get('devices')).status, 200);
      const wanted = await prepare(little, { do: 'device.rename', node_id: 'node-mgk-NAS', name: 'Other' });
      assert.deepStrictEqual([wanted.status, wanted.body.code], [403, 'not_for_this_key']);
      assert.deepStrictEqual(Object.keys(ManageAnswers).sort(), Object.keys({ ...WRITE, ...READ }).sort());
    });
  });

  describe('a list of changes', () => {
    it('changes nothing until somebody approves it, and then all of it', async () => {
      const program = await connected();
      const answer = await prepare(
        program,
        { ...PHOTOS, access: [toAnna] },
        { do: 'group.create', name: 'Family', members: [{ user_id: 'usr-mgk-anna' }] },
        { do: 'device.rename', node_id: 'node-mgk-Desk', name: 'Studio' }
      );
      assert.strictEqual(answer.status, 202, JSON.stringify(answer.body));
      assert.deepStrictEqual(await services(), []);
      assert.strictEqual((await pool.query('SELECT 1 FROM access_groups WHERE follows IS NULL')).rowCount, 0);

      const [plan] = await plans();
      assert.strictEqual(plan.key.name, 'Automation');
      const [create, group, rename] = plan.steps;
      assert.strictEqual(create.service.lan_host, '192.168.7.20');
      assert.strictEqual(create.service.device.address, '100.64.87.1');
      assert.deepStrictEqual(create.access[0].user, { id: 'usr-mgk-anna', name: 'mgk-anna', role: 'member' });
      assert.deepStrictEqual(group.group.members, [{ user_id: 'usr-mgk-anna', name: 'mgk-anna' }]);
      assert.deepStrictEqual([rename.before.name, rename.device.name, rename.device.was], ['Desk', 'Studio', 'Desk']);

      const done = await approve(plan);
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.strictEqual((await services())[0].name, 'Photos');
      const told = (await program.get(`plans/${answer.body.plan.id}`)).body.plan;
      assert.strictEqual(told.state, 'applied');
      assert.ok(told.result[0].service_id);
      const { rows } = await pool.query(
        `SELECT event_type, actor_username, metadata_json->>'key' AS key FROM audit_events
          WHERE metadata_json->>'plan_id' = $1 ORDER BY sequence_num`,
        [plan.id]
      );
      assert.deepStrictEqual(
        rows.map((r) => [r.event_type, r.actor_username, r.key]),
        ['MANAGE_PLAN_APPROVED', 'SERVICE_CREATED', 'ACCESS_GROUP_CREATED', 'NODE_RENAMED'].map((e) => [
          e,
          'mgk-admin',
          'Automation'
        ])
      );
      assert.strictEqual((await approve(plan)).status, 404);
    });

    it('cannot be approved by its own key, by a member, or by another organisation', async () => {
      const program = await connected();
      await prepare(program, PHOTOS);
      const [plan] = await plans();
      for (const path of [`plans/${plan.id}/approve`, `plans/${plan.id}`]) {
        assert.ok([401, 404].includes((await program.post(path, { mark: plan.mark })).status), path);
      }
      const asProgram = program.signed('POST', `/api/manage-keys/plans/${plan.id}/approve`, { mark: plan.mark });
      assert.strictEqual((await program.send(asProgram)).status, 401);
      assert.strictEqual((await approve(plan, 'anna')).status, 403);
      assert.strictEqual((await approve(plan, 'stranger')).status, 404);
      assert.deepStrictEqual(await services(), []);
    });

    it('is approved exactly as it was shown', async () => {
      const program = await connected();
      await prepare(program, PHOTOS);
      const [plan] = await plans();
      assert.strictEqual((await approve(plan, 'admin', 'f'.repeat(64))).body.code, 'not_what_was_shown');
      assert.strictEqual((await console_('post', `/api/manage-keys/plans/${plan.id}/approve`, {})).status, 400);
      // Somebody who can write to the table cannot make the page say one thing and the list do another.
      await pool.query(`UPDATE manage_plans SET steps = jsonb_set(steps, '{0,lan_host}', '"192.168.7.1"')`);
      assert.strictEqual((await approve(plan)).body.code, 'changed_meanwhile');
      assert.deepStrictEqual(await services(), []);
    });

    it('is over when something it was shown with is another one now', async () => {
      const program = await connected();
      const swap = async () => {
        await pool.query("UPDATE nodes SET name = 'x' WHERE id = 'node-mgk-NAS'");
        await pool.query("UPDATE nodes SET name = 'NAS' WHERE id = 'node-mgk-Desk'");
        await pool.query("UPDATE nodes SET name = 'Desk' WHERE id = 'node-mgk-NAS'");
      };
      const group = async () => {
        const made = await console_('post', '/api/groups', { name: 'Family', members: [] });
        return made.body.group.id;
      };
      const cases = {
        'two names were swapped': [async () => PHOTOS, swap],
        'somebody joined the group': [
          async () => ({ ...PHOTOS, access: [{ subject: 'group', id: await group(), minutes: null }] }),
          async ({ access }) =>
            console_('post', `/api/groups/${access[0].id}/members`, { members: [{ user_id: 'usr-mgk-bruno' }] })
        ],
        'the person has another role': [
          async () => ({ ...PHOTOS, access: [toAnna] }),
          () => pool.query("UPDATE memberships SET role = 'auditor' WHERE user_id = 'usr-mgk-anna'")
        ],
        'the port went to something else': [
          async () => PHOTOS,
          () => console_('post', '/api/services', { node_id: 'node-mgk-NAS', name: 'Other', kind: 'web', port: 2283 })
        ]
      };
      for (const [name, [step, meanwhile]] of Object.entries(cases)) {
        await pool.query('DELETE FROM services');
        const one = await step();
        const answer = await prepare(program, one);
        assert.strictEqual(answer.status, 202, `${name} ${JSON.stringify(answer.body)}`);
        const plan = (await plans()).at(-1);
        await meanwhile(one);
        const refused = await approve(plan);
        assert.deepStrictEqual([refused.status, refused.body.code], [409, 'changed_meanwhile'], name);
        assert.ok(!(await services()).some((s) => s.name === 'Photos'), name);
        assert.strictEqual((await program.get(`plans/${plan.id}`)).body.plan.state, 'changed', name);
        assert.strictEqual((await approve(plan)).status, 404, name);
      }
      await pool.query("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-mgk-anna'");
    });

    it('does nothing of a list when one line of it cannot be done', async () => {
      const program = await connected();
      const answer = await prepare(program, PHOTOS, { do: 'device.rename', node_id: 'node-mgk-Desk', name: 'Attic' });
      assert.strictEqual(answer.status, 202);
      const [plan] = await plans();
      await pool.query("UPDATE nodes SET name = 'Attic' WHERE id = 'node-mgk-Phone'");
      assert.strictEqual((await approve(plan)).body.code, 'changed_meanwhile');
      assert.deepStrictEqual(await services(), []);
      const bad = await prepare(program, PHOTOS, { do: 'device.rename', node_id: 'node-mgk-Desk', name: 'Attic' });
      assert.deepStrictEqual([bad.status, bad.body.code, bad.body.step], [409, 'name_in_use', 1]);
    });

    it('is undone whole when the connection is lost before the commit', async () => {
      const program = await connected();
      await prepare(program, PHOTOS);
      const [plan] = await plans();
      await pool.query(`CREATE OR REPLACE FUNCTION mgk_cut() RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_terminate_backend(pg_backend_pid()); RETURN NEW; END $$`);
      await pool.query(
        "CREATE TRIGGER mgk_cut BEFORE INSERT ON audit_events FOR EACH ROW WHEN (NEW.event_type = 'SERVICE_CREATED') EXECUTE FUNCTION mgk_cut()"
      );
      try {
        assert.strictEqual((await approve(plan)).status, 500);
      } finally {
        await pool.query('DROP FUNCTION mgk_cut CASCADE');
      }
      assert.deepStrictEqual(await services(), []);
      assert.strictEqual((await plans()).length, 1);
      assert.strictEqual((await approve(plan)).status, 200);
    });

    it('tells what a name was before a key changed it', async () => {
      const program = await connected();
      await prepare(program, { do: 'device.rename', node_id: 'node-mgk-NAS', name: 'Attic' });
      await approve((await plans())[0]);
      await prepare(program, PHOTOS);
      assert.strictEqual((await plans())[0].steps[0].service.device.was, 'NAS');
      await pool.query("UPDATE manage_renames SET at = NOW() - INTERVAL '31 days'");
      await prepare(program, { ...PHOTOS, name: 'Later' });
      assert.strictEqual((await plans())[1].steps[0].service.device.was, undefined);
    });

    it('is judged by the policy tests before anybody is asked', async () => {
      await pool.query(
        `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
         VALUES ('apt-mgk', $1, '100.64.87.3', '100.64.87.1', 'TCP', 2283, 'ACCEPT')`,
        [ORG]
      );
      const program = await connected();
      const refused = await prepare(program, PHOTOS);
      assert.deepStrictEqual([refused.status, refused.body.code], [409, 'policy_tests_failed']);
      const phone = { subject: 'device', id: 'node-mgk-Phone', minutes: null };
      assert.strictEqual((await prepare(program, { ...PHOTOS, access: [phone] })).status, 202);
    });

    it('answers a hidden thing as one that is not there', async () => {
      const program = await connected();
      const answers = async (id) => {
        const all = [
          await prepare(program, { ...PHOTOS, node_id: id }),
          await prepare(program, { ...PHOTOS, access: [{ subject: 'device', id, minutes: null }] }),
          await prepare(program, { do: 'device.rename', node_id: id, name: 'Mine' }),
          await prepare(program, { do: 'group.create', name: 'G', members: [{ node_id: id }] })
        ];
        return all.map((a) => [a.status, a.body]);
      };
      const hidden = await answers('node-mgk-Secret');
      assert.deepStrictEqual(hidden, await answers('node-mgk-nobody'));
      assert.deepStrictEqual(hidden, await answers('node-mgk-Foreign'));
      assert.ok(hidden.every(([status]) => status === 404));
    });

    it('is not done by somebody who ran the organisation when they pressed and does not any more', async () => {
      const program = await connected();
      await prepare(program, PHOTOS);
      const [plan] = await plans();
      // Past the door already, as an administrator who loses the role at that moment.
      await assert.rejects(ManagePlans.approve(ORG, plan.id, plan.mark, { id: 'usr-mgk-anna', username: 'mgk-anna' }), {
        status: 403,
        code: 'administrators_only'
      });
      assert.ok(!(await services()).some((one) => one.name === 'Photos'));
      assert.deepStrictEqual(
        (await plans()).map((one) => one.id),
        [plan.id]
      );
    });

    it('is done once, however often it is sent', async () => {
      const program = await connected();
      const list = { act_id: act(), steps: [PHOTOS] };
      const [one, two] = await Promise.all([program.post('plans', list), program.post('plans', list)]);
      assert.strictEqual(one.body.plan.id, two.body.plan.id);
      assert.strictEqual((await plans()).length, 1);
      const other = await program.post('plans', { ...list, steps: [{ ...PHOTOS, name: 'Other' }] });
      assert.strictEqual(other.body.code, 'act_used');
      await approve((await plans())[0]);
      assert.strictEqual((await program.post('plans', list)).body.plan.state, 'applied');
      assert.strictEqual((await services()).length, 1);
    });

    it('stays refused for a day when it was rejected, also through another key', async () => {
      const [one, two] = [await connected(), await connected({ name: 'Second' })];
      await prepare(one, PHOTOS);
      const [plan] = await plans();
      assert.strictEqual((await console_('post', `/api/manage-keys/plans/${plan.id}/reject`, {})).status, 200);
      for (const program of [one, two])
        assert.strictEqual((await prepare(program, PHOTOS)).body.code, 'rejected_today');
      await pool.query("UPDATE manage_plans SET decided_at = NOW() - INTERVAL '25 hours'");
      assert.strictEqual((await prepare(one, PHOTOS)).status, 202);
      const [again] = await plans();
      assert.strictEqual(
        (await console_('post', `/api/manage-keys/plans/${again.id}/reject`, { revoke: true })).status,
        200
      );
      assert.strictEqual((await one.get('me')).status, 401);
      assert.strictEqual((await two.get('me')).status, 200);
    });

    it('waits for a day, and tries out without leaving anything', async () => {
      const program = await connected();
      const tried = await program.post('plans', { act_id: act(), steps: [PHOTOS], dry_run: true });
      assert.deepStrictEqual([tried.status, tried.body.plan.state], [200, 'dry_run']);
      assert.deepStrictEqual(await plans(), []);
      const { body } = await prepare(program, PHOTOS);
      await pool.query("UPDATE manage_plans SET ends_at = NOW() - INTERVAL '1 second'");
      assert.deepStrictEqual(await plans(), []);
      assert.strictEqual((await program.get(`plans/${body.plan.id}`)).body.plan.state, 'expired');
    });

    it('takes no step it does not know, and no field it does not know', async () => {
      const program = await connected();
      const many = Array.from({ length: 21 }, () => PHOTOS);
      for (const steps of [
        [],
        many,
        [null],
        [{ do: 'user.create', name: 'x' }],
        [{ do: '__proto__' }],
        [{ do: 'constructor' }],
        [{ ...PHOTOS, id: 'svc-mine' }],
        [{ ...PHOTOS, access: [{ ...toAnna, answers: 'req-1' }] }],
        [{ do: 'service.update', service_id: 'x' }],
        [{ do: 'group.add', group_id: 'x', members: [] }]
      ]) {
        const answer = await program.post('plans', { act_id: act(), steps });
        assert.strictEqual(answer.status, 400, JSON.stringify(steps).slice(0, 80));
      }
      assert.strictEqual((await program.post('plans', { act_id: act(), steps: [PHOTOS], at_once: true })).status, 400);
      assert.strictEqual((await program.post('plans', { act_id: 'short', steps: [PHOTOS] })).status, 400);
    });

    it('changes, takes away and deletes what is there', async () => {
      const program = await connected();
      await prepare(program, { ...PHOTOS, access: [toAnna] });
      await approve((await plans())[0]);
      const [service] = (await program.get('services')).body.services;
      await prepare(program, { do: 'service.update', service_id: service.id, lan_host: '192.168.7.30' });
      const [update] = await plans();
      assert.deepStrictEqual(
        [update.steps[0].before.lan_host, update.steps[0].service.lan_host, update.steps[0].access[0].user.name],
        ['192.168.7.20', '192.168.7.30', 'mgk-anna']
      );
      await approve(update);
      await prepare(program, { do: 'group.create', name: 'Family', members: [{ user_id: 'usr-mgk-anna' }] });
      await approve((await plans())[0]);
      const family = (await program.get('groups')).body.groups.find((g) => g.name === 'Family');
      await prepare(
        program,
        { do: 'group.add', group_id: family.id, members: [{ user_id: 'usr-mgk-bruno' }] },
        { do: 'group.take', group_id: family.id, member_id: family.members[0].id },
        { do: 'access.give', service_id: service.id, access: [{ subject: 'group', id: family.id, minutes: 60 }] }
      );
      const [several] = await plans();
      assert.deepStrictEqual(several.steps[2].access[0].group.members, [
        { user_id: 'usr-mgk-bruno', name: 'mgk-bruno' }
      ]);
      assert.strictEqual((await approve(several)).status, 200);
      // A device in a group is told as one, also with the name it had before a key gave it that of a person.
      await prepare(program, { do: 'device.rename', node_id: 'node-mgk-Phone', name: 'Anna' });
      assert.strictEqual((await approve((await plans())[0])).status, 200);
      await prepare(
        program,
        { do: 'group.add', group_id: family.id, members: [{ node_id: 'node-mgk-Phone' }] },
        { do: 'group.create', name: 'Work', description: 'Only for work', members: [] }
      );
      const [named] = await plans();
      const { address, owner, ...phone } = named.steps[0].group.members.at(-1);
      assert.deepStrictEqual(phone, { node_id: 'node-mgk-Phone', name: 'Anna', was: 'Phone' });
      assert.ok(address.startsWith('100.64.87.') && owner.startsWith('mgk-'), `${address} ${owner}`);
      assert.strictEqual(named.steps[1].group.description, 'Only for work');
      await console_('post', `/api/manage-keys/plans/${named.id}/reject`, {});
      await pool.query("UPDATE nodes SET name = 'Phone' WHERE id = 'node-mgk-Phone'");
      await prepare(
        program,
        { do: 'service.delete', service_id: service.id },
        { do: 'group.delete', group_id: family.id }
      );
      const done = await approve((await plans())[0]);
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.deepStrictEqual(await services(), []);
    });
  });

  describe('at once', () => {
    async function given(list) {
      const made = await console_('post', '/api/services', {
        node_id: 'node-mgk-NAS',
        name: 'Files',
        kind: 'web',
        port: 80,
        access: list
      });
      const { rows } = await pool.query('SELECT id, subject FROM service_grants WHERE service_id = $1 ORDER BY id', [
        made.body.service.id
      ]);
      return rows.map((g) => ({
        do: 'access.take',
        service_id: made.body.service.id,
        access_id: g.id,
        subject: g.subject
      }));
    }
    const bare = ({ subject, ...step }) => step;

    it('goes only the access of somebody who does not run the network', async () => {
      const program = await connected();
      const family = (await console_('post', '/api/groups', { name: 'Mixed', members: [{ user_id: 'usr-mgk-owner' }] }))
        .body;
      // The phone is Anna's, and an administrator has signed in on it.
      const signedIn = (
        await console_('post', '/api/groups', { name: 'Phones', members: [{ node_id: 'node-mgk-Phone' }] })
      ).body;
      await pool.query(
        `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id, platform,
                                   device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at,
                                   auth_epoch, absolute_expires_at)
         VALUES ('ses-mgk', 'usr-mgk-owner', $1, $2, $2, 'node-mgk-Phone', 'linux', 'Phone', ARRAY['app:self'], 'mgk-a',
                 NOW() + INTERVAL '1 hour', 'mgk-r', NOW() + INTERVAL '1 day', 0, NOW() + INTERVAL '30 days')`,
        [ORG, 'a'.repeat(64)]
      );
      const waits = [
        { subject: 'user', id: 'usr-mgk-owner', minutes: null },
        { subject: 'device', id: 'node-mgk-Desk', minutes: null },
        { subject: 'group', id: family.group.id, minutes: null },
        { subject: 'group', id: signedIn.group.id, minutes: null },
        { subject: 'everyone', minutes: null }
      ];
      for (const one of waits) {
        await pool.query('DELETE FROM services');
        const [step] = await given([one]);
        const answer = await prepare(program, bare(step));
        assert.strictEqual(answer.status, 202, `${one.subject} ${JSON.stringify(answer.body)}`);
      }
      await pool.query("DELETE FROM app_sessions WHERE node_id = 'node-mgk-Phone'");
      for (const one of [toAnna, { subject: 'device', id: 'node-mgk-Phone', minutes: null }]) {
        await pool.query('DELETE FROM services');
        const [step] = await given([one]);
        const answer = await prepare(program, bare(step));
        assert.deepStrictEqual([answer.status, answer.body.plan.state], [200, 'applied'], one.subject);
        assert.strictEqual((await pool.query('SELECT 1 FROM service_grants')).rowCount, 0);
      }
    });

    it('never goes together with something that opens, nor more than ten times a day', async () => {
      const program = await connected();
      const [step] = await given([toAnna]);
      assert.strictEqual((await prepare(program, bare(step), PHOTOS)).status, 202);
      await pool.query("UPDATE manage_plans SET at_once = TRUE, state = 'applied', decided_at = NOW(), changes = 10");
      assert.strictEqual((await prepare(program, bare(step))).status, 202);
      assert.strictEqual((await pool.query('SELECT 1 FROM service_grants')).rowCount, 1);
    });
  });

  describe('the end of a key', () => {
    const works = async (program) => (await program.get('me')).status === 200;

    it('comes with the time, with 90 days unused, by hand, and with its list', async () => {
      const timed = await connected({ days: 1 });
      await pool.query(
        "UPDATE manage_keys SET created_at = NOW() - INTERVAL '2 days', expires_at = NOW() - INTERVAL '1 day'"
      );
      assert.ok(!(await works(timed)));

      const endless = await connected({ days: null, name: 'Endless' });
      await prepare(endless, PHOTOS);
      await pool.query("UPDATE manage_keys SET created_at = NOW() - INTERVAL '400 days' WHERE id = $1", [endless.id]);
      assert.ok(await works(endless));
      await pool.query('UPDATE manage_keys SET last_used_on = CURRENT_DATE - 91 WHERE id = $1', [endless.id]);
      assert.ok(!(await works(endless)));
      assert.deepStrictEqual(await plans(), []);
      const listed = (await console_('get', '/api/manage-keys')).body.keys;
      assert.deepStrictEqual(listed.map((k) => k.ended_why).sort(), ['time', 'unused']);

      const byHand = await connected({ name: 'By hand' });
      await prepare(byHand, { ...PHOTOS, name: 'Third' });
      const [plan] = await plans();
      assert.strictEqual((await console_('delete', `/api/manage-keys/${byHand.id}`)).status, 200);
      assert.ok(!(await works(byHand)));
      assert.strictEqual((await approve(plan)).status, 404);
    });

    it('comes with its maker: another role, a block, a new password, a no from NeroID', async () => {
      const ways = {
        role: [
          "UPDATE memberships SET role = 'member' WHERE user_id = $1",
          "UPDATE memberships SET role = 'admin' WHERE user_id = $1"
        ],
        block: [
          "UPDATE users SET status = 'suspended' WHERE id = $1",
          "UPDATE users SET status = 'active' WHERE id = $1"
        ],
        password: [
          "UPDATE users SET password_hash = password_hash || ' ' WHERE id = $1",
          'UPDATE users SET password_hash = trim(password_hash) WHERE id = $1'
        ]
      };
      for (const [name, [end, back]] of Object.entries(ways)) {
        const program = await connected({ name, who: 'owner' });
        assert.ok(await works(program));
        await pool.query(end, ['usr-mgk-owner']);
        await pool.query(back.replace("'admin'", "'owner'"), ['usr-mgk-owner']);
        assert.ok(!(await works(program)), name);
      }
      const program = await connected({ name: 'By sign-in' });
      await pool.query('UPDATE manage_keys SET by_provider = TRUE WHERE id = $1', [program.id]);
      assert.ok(!(await works(program)));
    });

    it('comes with the erasure of its organisation', async () => {
      await connected();
      const source = require('node:fs').readFileSync(require.resolve('../services/CryptoShreddingService'), 'utf8');
      assert.match(source, /DELETE FROM manage_keys WHERE organization_id/);
      assert.ok(CryptoShreddingService);
    });
  });

  it('writes nothing while a stand-in may be in command, and reads on', async () => {
    const program = await connected();
    await prepare(program, PHOTOS);
    const [plan] = await plans();
    const read = StandInState.read;
    StandInState.read = async () => ({ on_since: new Date(), phase: 'survival', running_until: null });
    try {
      assert.strictEqual((await prepare(program, { ...PHOTOS, name: 'Other' })).body.code, 'stand_in_waits');
      assert.strictEqual((await approve(plan)).body.code, 'stand_in_waits');
      assert.strictEqual((await program.get('services')).status, 200);
    } finally {
      StandInState.read = read;
    }
    assert.ok(!StandInState.mayBeElsewhere(null));
    const calm = { on_since: new Date(), phase: 'home', running_number: null, running_until: null };
    assert.ok(!StandInState.mayBeElsewhere(calm));
    assert.ok(StandInState.mayBeElsewhere({ ...calm, running_until: new Date(Date.now() + 60_000) }));
    assert.ok(StandInState.mayBeElsewhere({ ...calm, running_number: 3, read_number: 2, read_whole: true }));
  });

  it('tells that changes wait, and nothing that the program wrote', async () => {
    const openAlerts = async () => (await pool.query(AlertService.OPEN, [false, []])).rows;
    const program = await connected();
    await prepare(program, PHOTOS);
    const open = (await openAlerts()).filter((a) => a.kind === 'plan-waits');
    assert.strictEqual(open.length, 1);
    assert.ok(!JSON.stringify(open).includes('Photos'));
    await pool.query("UPDATE manage_keys SET kept_at = NOW() - INTERVAL '2 years'");
    assert.ok((await openAlerts()).some((a) => a.kind === 'key-needed'));
    await console_('post', `/api/manage-keys/${program.id}/keep`, {});
    assert.ok(!(await openAlerts()).some((a) => a.kind === 'key-needed'));
  });
});
