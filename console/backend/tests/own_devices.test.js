// "My own devices see each other" (ADR 0088): who reaches what, who may say so, and everything that ends it.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { openRanges } = require('../services/AclImpact');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const TotpService = require('../services/TotpService');

const ORG = 'org-own';
const ADDRESS = {
  'anna-laptop': '100.64.40.1',
  'anna-phone': '100.64.40.2',
  'anna-gateway': '100.64.40.3',
  'bob-laptop': '100.64.40.4',
  'bob-phone': '100.64.40.5',
  nobody: '100.64.40.6',
  shared: '100.64.40.7'
};
const PERSON = { anna: 'usr-own-anna', bob: 'usr-own-bob' };
const names = Object.keys(ADDRESS);
const idOf = (name) => `node-own-${name}`;
const newKey = () => crypto.randomBytes(32).toString('hex');

describe('the devices of one person', () => {
  let db;
  let pool;
  let app;
  const as = {};
  const secret = TotpService.generateSecret();

  const call = (who, method, path, body) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  /** What each node is told it may open, the same as the simulator, the preview and the policy tests say. */
  const reaches = async () => {
    const rules = await AclEngine.listRules(ORG);
    const defaultPolicy = await AclPolicyGuard.defaultPolicyOf(ORG);
    const open = AclEngine.opensByDefault(rules, defaultPolicy);
    const found = [];
    for (const from of names) {
      const compiled = await AclEngine.compilePolicyFor(idOf(from));
      for (const to of names.filter((name) => name !== from)) {
        const [source_ip, destination_ip] = [ADDRESS[from], ADDRESS[to]];
        const first = compiled.outbound_rules.find((r) => r.allowed_peer_vip === destination_ip);
        const sends = first?.action === 'ACCEPT';
        const inbound = (await AclEngine.compilePolicyFor(idOf(to))).inbound_rules;
        const takes = inbound.find((r) => r.allowed_peer_vip === source_ip)?.action === 'ACCEPT';
        const packet = { source_ip, destination_ip, protocol: 'TCP', port: 445 };
        const said = await AclEngine.simulatePacket({ ...packet, organizationId: ORG, defaultPolicy });
        const [test] = await AclPolicyGuard.failingTests({
          organizationId: ORG,
          rules,
          defaultPolicy,
          tests: [{ ...packet, expect: 'ACCEPT' }]
        });
        const preview = openRanges(rules, open, source_ip, destination_ip, 'TCP').length > 0;
        assert.deepStrictEqual(
          [takes, said.verdict === 'ACCEPT', !test, preview],
          [sends, sends, sends, sends],
          `${from} to ${to}: not everybody says the same`
        );
        if (sends) found.push(`${from}>${to}`);
      }
    }
    return found.sort();
  };
  const turn = (mode, devices = [], more = {}) =>
    call('admin', 'put', '/acl/own-devices', { mode, devices: devices.map(idOf), ...more });
  const say = (who, name, more = {}) =>
    call(who, 'put', `/devices/${idOf(name)}/own`, { totp_code: TotpService.generateTotp(secret), ...more });
  const freshCode = () => pool.query('UPDATE users SET totp_last_used_step = NULL');
  const version = async () => Number(await AclEngine.getEpoch('acl'));
  const ANNAS = [
    'anna-laptop>anna-gateway',
    'anna-laptop>anna-phone',
    'anna-phone>anna-gateway',
    'anna-phone>anna-laptop'
  ];

  before(async () => {
    db = await setupTestDatabase('own_devices');
    ({ pool } = db);
    app = createApp();
    await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'Own', 'own', 'deny')`, [
      ORG
    ]);
    for (const [name, role] of [
      ['admin', 'admin'],
      ['anna', 'member'],
      ['bob', 'member']
    ]) {
      const id = `usr-own-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', $2, $3)`,
        [id, role === 'admin' ? 'admin' : 'user', ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role
      ]);
      as[name] = await issueConsoleTestToken({ sub: id, id, username: id, role: 'user', organization_id: ORG });
    }
    await pool.query('UPDATE users SET totp_enabled = TRUE, totp_secret = $2 WHERE id = $1', [
      PERSON.anna,
      await CryptoShreddingService.sealForOrg(ORG, secret)
    ]);
  });

  beforeEach(async () => {
    for (const table of ['app_sessions', 'acl_rules', 'acl_policy_tests', 'nodes', 'network_routes']) {
      await pool.query(`DELETE FROM ${table}`);
    }
    await pool.query("UPDATE organizations SET own_devices = 'off', default_policy = 'deny' WHERE id = $1", [ORG]);
    for (const [i, name] of names.entries()) {
      const person = PERSON[name.split('-')[0]] ?? null;
      await pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, person_user_id, person_source, name, overlay_ipv4, overlay_ipv6, public_key,
                            role, is_healthy, profile_gateway_endpoint)
         VALUES ($1, $2, 'usr-own-admin', $3, $4, $5, $6, $7, $8, 'CLIENT_ORIGIN', TRUE, $9)`,
        [
          idOf(name),
          ORG,
          person,
          person && 'declared',
          name,
          ADDRESS[name],
          `fd00:40::${i + 1}`,
          newKey(),
          name === 'anna-gateway' ? 'vpn.example.org:51820' : null
        ]
      );
    }
    await freshCode();
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('reach each other only with the switch on, and one that carries others is only reached', async () => {
    assert.deepStrictEqual(await reaches(), []);
    const before = await version();
    assert.strictEqual((await turn('person', names.slice(0, 5))).status, 200);
    assert.ok((await version()) > before);
    assert.deepStrictEqual(await reaches(), [...ANNAS, 'bob-laptop>bob-phone', 'bob-phone>bob-laptop'].sort());
    assert.strictEqual((await turn('off')).status, 200);
    assert.deepStrictEqual(await reaches(), []);
  });

  it('are asked about one by one: a new device waits for a word of its person with a second factor', async () => {
    await turn('person', ['anna-laptop']);
    assert.deepStrictEqual(await reaches(), []);
    const { body } = await call('anna', 'get', '/devices/own');
    assert.strictEqual(body.own_devices.may_confirm, true);
    assert.deepStrictEqual(
      body.own_devices.devices.filter((d) => d.on).map((d) => d.id),
      [idOf('anna-laptop')]
    );

    assert.strictEqual((await say('anna', 'anna-phone', { totp_code: undefined })).body.code, 'second_factor_required');
    assert.strictEqual((await say('anna', 'anna-phone', { totp_code: '000000' })).body.code, 'second_factor_invalid');
    assert.deepStrictEqual(await reaches(), []);
    const before = await version();
    assert.strictEqual((await say('anna', 'anna-phone')).status, 200);
    assert.ok((await version()) > before);
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone', 'anna-phone>anna-laptop']);
    // The same code does not open a second one.
    assert.strictEqual((await say('anna', 'anna-gateway')).body.code, 'second_factor_invalid');

    await freshCode();
    assert.strictEqual((await say('anna', 'bob-phone')).status, 404);
    assert.strictEqual((await say('anna', 'nobody')).status, 404);
    assert.strictEqual((await say('bob', 'bob-phone')).body.code, 'administrator_confirms', 'a password is not enough');
    assert.strictEqual((await call('anna', 'delete', `/devices/${idOf('anna-phone')}/own`)).status, 200);
    assert.deepStrictEqual(await reaches(), []);
  });

  it('can be left to administrators', async () => {
    await turn('person', ['anna-laptop']);
    await say('anna', 'anna-phone');
    await pool.query("UPDATE organizations SET own_devices = 'admin' WHERE id = $1", [ORG]);
    assert.deepStrictEqual(await reaches(), [], 'what the person said does not count then');
    await freshCode();
    assert.strictEqual((await say('anna', 'anna-phone')).body.code, 'administrator_confirms');
    assert.strictEqual(
      (await call('admin', 'put', `/nodes/${idOf('anna-phone')}/person`, { user_id: PERSON.anna })).status,
      200
    );
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone', 'anna-phone>anna-laptop']);
  });

  const start = async () => {
    await turn('person', ['anna-laptop', 'anna-phone', 'bob-laptop']);
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone', 'anna-phone>anna-laptop']);
    return version();
  };
  const set = (name, what, ...values) => pool.query(`UPDATE nodes SET ${what} WHERE id = $1`, [idOf(name), ...values]);
  const session = (name, user) =>
    pool.query(
      `INSERT INTO app_sessions (id, node_id, user_id, organization_id, installation_public_key, signing_public_key,
                                 device_name, platform, scopes, access_hash, access_expires_at, refresh_hash,
                                 refresh_expires_at, auth_epoch, absolute_expires_at)
       VALUES ($1, $2, $3, $4, $1, $1, $1, 'windows', '{app:self}', $1, NOW() + INTERVAL '1 hour', $1,
               NOW() + INTERVAL '1 day', 1, NOW() + INTERVAL '1 day')`,
      [newKey(), idOf(name), user, ORG]
    );
  for (const [what, end, forGood] of [
    ['another person', () => set('anna-phone', 'person_user_id = $2', PERSON.bob), true],
    ['nobody', () => set('anna-phone', "person_user_id = NULL, person_source = 'assigned'"), true],
    ['a block', () => set('anna-phone', 'is_quarantined = TRUE'), false],
    ['a new key that was not shown together with the old', () => set('anna-phone', 'public_key = $2', newKey()), false],
    ['its removal', () => pool.query('DELETE FROM nodes WHERE id = $1', [idOf('anna-phone')]), true],
    ['somebody else who signs in on it', () => session('anna-phone', PERSON.bob), true],
    [
      'a block of the person',
      () => pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [PERSON.anna]),
      false
    ]
  ]) {
    it(`end with ${what}, at once`, async () => {
      const before = await start();
      await end();
      assert.ok((await version()) > before, 'the nodes are not told');
      if (what !== 'its removal') assert.deepStrictEqual(await reaches(), []);
      const { rowCount } = await pool.query('SELECT 1 FROM own_devices WHERE node_id = $1', [idOf('anna-phone')]);
      assert.strictEqual(rowCount, forGood ? 0 : 1);
      await pool.query("UPDATE users SET status = 'active'");
      if (what === 'another person') {
        await set('anna-phone', 'person_user_id = $2', PERSON.anna);
        assert.deepStrictEqual(await reaches(), [], 'coming back does not bring it back');
      }
    });
  }

  it('are only those that somebody confirmed, also when a person is signed in on one', async () => {
    await turn('person', ['anna-laptop']);
    await session('nobody', PERSON.anna);
    assert.deepStrictEqual(await reaches(), []);
    const { body } = await call('anna', 'get', '/devices/own');
    assert.strictEqual(body.own_devices.devices.find((d) => d.id === idOf('nobody')).on, false);
    assert.strictEqual((await say('anna', 'nobody')).status, 200);
    assert.deepStrictEqual(await reaches(), ['anna-laptop>nobody', 'nobody>anna-laptop']);
    await pool.query('UPDATE app_sessions SET revoked_at = NOW()');
    assert.deepStrictEqual(await reaches(), [], 'not while its person is signed out');
    const kept = async () =>
      (await pool.query('SELECT 1 FROM own_devices WHERE node_id = $1', [idOf('nobody')])).rowCount;
    assert.strictEqual(await kept(), 1);
    await pool.query('UPDATE app_sessions SET banned = TRUE');
    assert.strictEqual(await kept(), 0, 'revoked for good');
  });

  it('are told to their person, once, whoever said it', async () => {
    const AlertService = require('../services/AlertService');
    const told = async () =>
      (await pool.query(AlertService.OPEN, [true, AlertService.EXIT_ROLES])).rows.filter(
        (f) => f.kind === 'own-device' && f.about === PERSON.anna
      ).length;
    await turn('person', ['anna-laptop']);
    assert.strictEqual(await told(), 1);
    await turn('person', ['anna-laptop']);
    await say('anna', 'anna-phone');
    assert.strictEqual(await told(), 2);
  });

  it('are not told of a device that an administrator names while the switch is off, but when it is turned on', async () => {
    const AlertService = require('../services/AlertService');
    const told = async () =>
      (await pool.query(AlertService.OPEN, [true, AlertService.EXIT_ROLES])).rows.filter((f) => f.kind === 'own-device')
        .length;
    const name = () => call('admin', 'put', `/nodes/${idOf('anna-phone')}/person`, { user_id: PERSON.anna });
    assert.strictEqual((await name()).status, 200);
    assert.strictEqual(await told(), 0);
    await turn('person', ['anna-laptop', 'anna-phone']);
    assert.strictEqual(await told(), 2);
    await call('anna', 'delete', `/devices/${idOf('anna-phone')}/own`);
    await name();
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone', 'anna-phone>anna-laptop']);
  });

  it('are all forgotten when it is turned off, the blocked ones too', async () => {
    await turn('person', ['anna-laptop', 'anna-phone']);
    await set('anna-phone', 'is_quarantined = TRUE');
    await turn('off');
    assert.strictEqual((await pool.query('SELECT 1 FROM own_devices')).rowCount, 0);
    await turn('person', ['anna-laptop']);
    await set('anna-phone', 'is_quarantined = FALSE');
    assert.deepStrictEqual(await reaches(), [], 'it comes back without anybody having ticked it');
  });

  it('stop sending when a device begins to carry the traffic of others', async () => {
    const before = await start();
    await set('anna-phone', "role = 'EXIT_BRIDGE'");
    assert.ok((await version()) > before);
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone']);
  });

  it('give way to a rule that drops, and close no open network', async () => {
    await start();
    await AclEngine.createRule(
      { source_cidr: `${ADDRESS['anna-phone']}/32`, destination_cidr: '0.0.0.0/0', action: 'DROP', priority: 9999 },
      { organizationId: ORG }
    );
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone']);
    await pool.query('DELETE FROM acl_rules');
    await pool.query("UPDATE organizations SET default_policy = 'open' WHERE id = $1", [ORG]);
    assert.strictEqual((await reaches()).length, names.length * (names.length - 1));
  });

  it('are looked at before, together with what happens without a rule, and judged by the policy tests', async () => {
    await pool.query("UPDATE organizations SET default_policy = 'open' WHERE id = $1", [ORG]);
    const asked = { mode: 'person', devices: ['anna-laptop', 'anna-phone'].map(idOf), default_policy: 'deny' };
    const look = await call('admin', 'post', '/acl/own-devices/impact', asked);
    assert.strictEqual(look.status, 200, JSON.stringify(look.body));
    assert.strictEqual(look.body.summary.unchanged, 2);
    assert.strictEqual((await call('admin', 'get', '/acl/own-devices')).body.mode, 'off', 'nothing was written');

    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('t1', $1, $2, $3, 'TCP', 22, 'DROP')`,
      [ORG, ADDRESS['anna-phone'], ADDRESS['anna-laptop']]
    );
    assert.strictEqual((await call('admin', 'put', '/acl/own-devices', asked)).status, 409);
    assert.strictEqual((await call('admin', 'get', '/acl/own-devices')).body.mode, 'off');
    await pool.query('DELETE FROM acl_policy_tests');
    assert.strictEqual((await call('admin', 'put', '/acl/own-devices', asked)).status, 200);
    assert.deepStrictEqual(await reaches(), ['anna-laptop>anna-phone', 'anna-phone>anna-laptop']);

    assert.strictEqual((await turn('person', ['nobody'])).body.code, 'no_such_device');
    assert.strictEqual((await turn('all')).status, 400);
    assert.strictEqual((await call('anna', 'put', '/acl/own-devices', asked)).status, 403);
    assert.strictEqual((await call('anna', 'get', '/acl/own-devices')).status, 403);
  });

  it('stays confirmed for nobody when somebody else signs in at the same moment', async () => {
    const OwnDevices = require('../services/OwnDevices');
    const [confirming, signingIn] = [await pool.connect(), await pool.connect()];
    try {
      await confirming.query('BEGIN');
      await OwnDevices.confirm(confirming, idOf('anna-laptop'), PERSON.anna, true);
      await signingIn.query('BEGIN');
      const arrives = signingIn
        .query(
          `INSERT INTO app_sessions (id, node_id, user_id, organization_id, installation_public_key, signing_public_key,
             device_name, platform, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at, auth_epoch,
             absolute_expires_at)
           VALUES ('ses-at-once', $1, $2, $3, $4, $4, 'd', 'linux', '{}', 'at-once', NOW() + INTERVAL '1 hour', 'at-once',
             NOW() + INTERVAL '1 day', 0, NOW() + INTERVAL '1 day')`,
          [idOf('anna-laptop'), PERSON.bob, ORG, newKey()]
        )
        .then(() => signingIn.query('COMMIT'));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await confirming.query('COMMIT');
      await arrives;
    } finally {
      confirming.release();
      signingIn.release();
    }
    const { rows } = await pool.query('SELECT user_id FROM own_devices WHERE node_id = $1', [idOf('anna-laptop')]);
    assert.deepStrictEqual(rows, []);
  });
});
