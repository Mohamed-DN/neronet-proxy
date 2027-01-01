// What two administrators erase together is gone, and what stays is what the page says (ADR 0107).
const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { fillTables } = require('./helpers/fillTables');
const { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH } = require('./helpers/longStanding');
const { createApp } = require('../server');
const { closeValkey } = require('../db/valkey');
const { CryptoShreddingService } = require('../services/CryptoShreddingService');
const { KEPT, ERASED, ERASED_LAST, STAYS } = require('../services/erasureTables');
const Keys = require('../services/PreAuthKeyService');
const MemberRemoval = require('../services/MemberRemoval');
const TotpService = require('../services/TotpService');
const { settleAuditWrites } = require('../utils/audit');

/** What the tables want that the types of their columns do not say. Everything belongs to org-x or to its people. */
const [SESSION, ISSUANCE] = [crypto.randomUUID(), crypto.randomUUID()];
const OWN = {
  access_group_members: { user_id: 'usr-only-x' },
  bots: { kind: 'programs' },
  connect_keys: { can: ['devices'] },
  manage_keys: { can: { services: 'write' } },
  console_browser_contexts: { id: crypto.randomUUID() },
  console_browser_operations: { successor_issuance_id: ISSUANCE },
  console_browser_issuances: { id: ISSUANCE },
  console_sessions: { id: SESSION },
  refresh_tokens: { session_id: SESSION },
  console_mfa_challenges: { access_tier: 'standard', expires_at: new Date(Date.now() + 60_000) },
  service_grants: { subject: 'user', user_id: 'usr-only-x' },
  service_requests: { minutes: 60 },
  spaces: { name: 'photos' },
  split_dns: { domains: ['home.example'] },
  resting_service_addresses: { until: new Date(Date.now() + 86_400_000) },
  services: { kind: 'web', protocol: 'TCP', port: 443, organization_id: 'org-x' },
  transport_relays: { relay_id: 'relay-one', url: 'https://relay.example', capability: 'derp-v2' },
  user_connection_orders: { connection_order: ['wireguard'] },
  nuke_authorizations: { status: 'rejected' },
  app_key_bans: { banned_at: new Date(Date.now() - 86_400_000) }
};
const [STOLEN, HONEST] = ['a'.repeat(64), 'b'.repeat(64)];
/** There already, in every database. */
const THERE = ['privacy_settings', 'organization_modules', '_migrations', 'mesh_epochs'];
/** What an empty organisation is made of. */
const FRESH = ['organizations', 'organization_modules', 'compartments', 'memberships', 'organization_keys'];

describe('An erasure that two administrators approve', () => {
  let db;
  let pool;
  let app;
  before(() => {
    app = createApp();
  });
  beforeEach(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    await makeAccountsLongStanding(pool);
  });
  afterEach(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });
  after(() => closeValkey());

  const as = (token, method, path, body) =>
    request(app)[method](path).set('Authorization', `Bearer ${token}`).send(body);
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  const count = async (table) => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n;
  const seeds = {};

  async function person(id, { role = 'user', org, member = [], secondFactor = false, password = OWN_PASSWORD_HASH }) {
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $2, $3, $4, $5)`,
      [id, `${id}@example.test`, password, role, org]
    );
    for (const [organization, as = 'member'] of member) {
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}-${organization}`,
        id,
        organization,
        as
      ]);
    }
    if (secondFactor) {
      seeds[id] = TotpService.generateSecret();
      await pool.query('UPDATE users SET totp_enabled = TRUE, totp_secret = $2 WHERE id = $1', [
        id,
        await CryptoShreddingService.sealForOrg(org, seeds[id])
      ]);
    }
  }

  let nodes = 0;
  async function device(id, org, owner, compartment = null) {
    const key = crypto.randomBytes(32);
    await pool.query(
      `INSERT INTO nodes (id, user_id, name, public_key, overlay_ipv4, overlay_ipv6, organization_id, compartment_id)
       VALUES ($1, $2, $1, $3, $4, $5, $6, $7)`,
      [id, owner, key.toString('base64'), `100.97.1.${++nodes}`, `fd97::1:${nodes}`, org, compartment]
    );
    return key.toString('hex');
  }

  /** Two organisations beside the one of the server, people of one, of both and of the platform. */
  async function network() {
    await pool.query(
      "INSERT INTO organizations (id, name, slug) VALUES ('org-x', 'Studio X', 'x'), ('org-y', 'Home Y', 'y')"
    );
    await person('adm-one', { role: 'super-admin', org: 'org-default', secondFactor: true });
    await person('adm-two', { role: 'super-admin', org: 'org-x', secondFactor: true });
    await person('usr-only-x', { org: 'org-x', member: [['org-x', 'owner']], secondFactor: true });
    await person('usr-both', { org: 'org-x', member: [['org-x'], ['org-y', 'owner']], secondFactor: true });
    await person('usr-only-y', { org: 'org-y', member: [['org-y']] });
  }

  const tokenOf = async (id) => {
    const [user] = await rows('SELECT id, username, role, organization_id FROM users WHERE id = $1', [id]);
    return issueConsoleTestToken(user, { expiresIn: '1h' });
  };

  /** Asks as one and approves as the other, as the page does. */
  async function erase(targetType, targetId, { asks = 'adm-one', approves = 'adm-two' } = {}) {
    const asked = await as(await tokenOf(asks), 'post', '/api/nuke/dual-auth/request', {
      target_type: targetType,
      target_id: targetId,
      comment: 'we close',
      current_password: OWN_PASSWORD
    });
    assert.strictEqual(asked.status, 201, JSON.stringify(asked.body));
    const id = asked.body.authorization.id;
    const approved = await as(await tokenOf(approves), 'post', `/api/nuke/dual-auth/approve/${id}`, {
      comment: 'agreed',
      current_password: OWN_PASSWORD
    });
    return { id, status: approved.status, body: approved.body };
  }

  /** In through the front door, with the password and the code of the authenticator. */
  async function signIn(id) {
    const first = await request(app).post('/api/auth/login').send({ username: id, password: OWN_PASSWORD });
    if (!first.body.mfa_required) return first;
    return request(app)
      .post('/api/auth/mfa/verify')
      .set('Authorization', `Bearer ${first.body.mfa_token}`)
      .send({ code: TotpService.generateTotp(seeds[id]) });
  }

  describe('of the network', () => {
    it('answers for every table, and each row that is left is one that the list names', async () => {
      await network();
      await device('node-x', 'org-x', 'usr-only-x');
      const all = [...ERASED_LAST, ...ERASED, ...KEPT].filter((table) => !THERE.includes(table));
      assert.deepStrictEqual(
        await fillTables(pool, { tables: all, own: OWN }),
        {},
        'say in OWN what a row of it needs'
      );
      await pool.query("UPDATE users SET status = 'active', password_hash = $1 WHERE role = 'super-admin'", [
        OWN_PASSWORD_HASH
      ]);
      await pool.query('UPDATE organization_legal_holds SET active = FALSE');
      await pool.query('UPDATE stand_in SET on_since = NULL, ending = FALSE');
      for (const table of [...ERASED, ...ERASED_LAST]) assert.ok((await count(table)) > 0, `${table} has a row before`);
      const whole = ['revoked_keys', 'removed_node_keys', 'audit_siem_destinations', 'hidden_gone', 'warrant_canaries'];
      const before = Object.fromEntries(await Promise.all(whole.map(async (table) => [table, await count(table)])));

      const done = await erase('global', 'global');
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));

      for (const table of [...ERASED, ...ERASED_LAST]) {
        if (!STAYS[table] && !FRESH.includes(table)) assert.strictEqual(await count(table), 0, `${table} is empty`);
      }
      for (const table of whole) assert.ok((await count(table)) >= before[table], `${table} stays whole`);
      assert.deepStrictEqual(await rows('SELECT id, name FROM organizations'), [
        { id: 'org-default', name: 'Default Organization' }
      ]);
      assert.deepStrictEqual(
        await rows('SELECT user_id, organization_id, role FROM memberships ORDER BY user_id'),
        (await rows('SELECT id FROM users ORDER BY id')).map(({ id }) => ({
          user_id: id,
          organization_id: 'org-default',
          role: 'owner'
        }))
      );
      assert.deepStrictEqual(await rows("SELECT id FROM users WHERE role <> 'super-admin'"), []);
      assert.deepStrictEqual(
        await rows('SELECT id, status, initiator_comment, approver_comment FROM nuke_authorizations'),
        [{ id: done.id, status: 'executed', initiator_comment: null, approver_comment: null }]
      );
    });

    it('leaves the platform administrators their account, password, second factor and passkey, and no session', async () => {
      await network();
      await pool.query(
        `INSERT INTO passkeys (id, user_id, credential_id, handle, public_key, host, name) VALUES
           ($1, 'adm-two', 'cred-two', 'handle-two', 'key', 'console.example', 'phone'),
           ($2, 'usr-only-x', 'cred-x', 'handle-x', 'key', 'console.example', 'phone')`,
        [crypto.randomUUID(), crypto.randomUUID()]
      );
      await pool.query("UPDATE users SET oidc_sub = 'who-' || id, oidc_idp_id = NULL WHERE id = 'adm-two'");
      const standing = "SELECT console_auth_epoch::int AS epoch, oidc_sub FROM users WHERE id = 'adm-two'";
      const [{ epoch }] = await rows(standing);
      const old = await tokenOf('adm-one');
      const gone = await tokenOf('usr-only-y');
      assert.strictEqual((await erase('global', 'global')).status, 200);

      const [now] = await rows(standing);
      assert.ok(now.epoch > epoch);
      assert.strictEqual(now.oidc_sub, null);
      for (const token of [old, gone]) assert.strictEqual((await as(token, 'get', '/api/auth/me')).status, 401);
      assert.deepStrictEqual(await rows('SELECT user_id FROM passkeys'), [{ user_id: 'adm-two' }]);
      for (const id of ['adm-one', 'adm-two']) {
        const entered = await signIn(id);
        assert.strictEqual(entered.status, 200, `${id}: ${JSON.stringify(entered.body)}`);
        assert.ok(entered.body.token);
      }
      assert.strictEqual((await signIn('usr-only-x')).status, 401);
    });

    it('goes on refusing what was refused before, and does not bar a device that only went with the rest', async () => {
      await network();
      const key = await device('node-x', 'org-x', 'usr-only-x');
      await pool.query(
        `INSERT INTO app_key_bans (installation_public_key, node_id, organization_id, reason, banned_at)
         VALUES ('${STOLEN}', 'node-old', 'org-x', 'revoked', NOW() - INTERVAL '1 day')`
      );
      await pool.query(
        `INSERT INTO app_sessions (id, user_id, organization_id, installation_public_key, signing_public_key, node_id,
           platform, device_name, scopes, access_hash, access_expires_at, refresh_hash, refresh_expires_at, auth_epoch, absolute_expires_at)
         VALUES ('app-x', 'usr-only-x', 'org-x', '${HONEST}', '${HONEST}', 'node-x', 'android', 'phone', '{}', 'a', NOW(), 'r', NOW(), 1, NOW())`
      );
      const secret = `bootstrap-${crypto.randomUUID()}`;
      await Keys.ensureBootstrapKey(secret, 'adm-one');
      assert.strictEqual((await erase('global', 'global')).status, 200);

      assert.strictEqual(await count(`revoked_keys WHERE public_key_hex = '${key}'`), 1);
      assert.strictEqual(await count(`removed_node_keys WHERE public_key_hex = '${key}'`), 1);
      assert.deepStrictEqual(await rows('SELECT installation_public_key FROM app_key_bans'), [
        { installation_public_key: STOLEN }
      ]);
      await Keys.ensureBootstrapKey(secret, 'adm-one');
      assert.strictEqual((await Keys.validateAndConsumePreAuthKey(secret, 'CLIENT_ORIGIN')).ok, false);
    });

    it('is refused while survival mode keeps copies elsewhere, and while an administrator has no password here', async () => {
      await network();
      await pool.query("INSERT INTO stand_in (home_key, secrets, on_since) VALUES ('k', 's', NOW())");
      const refused = async (code) => {
        const people = await count('users');
        const { status, body } = await erase('global', 'global');
        assert.deepStrictEqual([status, body.code], [409, code]);
        assert.strictEqual(await count('organizations'), 3);
        assert.strictEqual(await count('users'), people);
        await pool.query('DELETE FROM nuke_authorizations');
        return body;
      };
      await refused('survival_mode_on');
      await pool.query('UPDATE stand_in SET on_since = NULL, ending = TRUE');
      await refused('survival_mode_ending');
      await pool.query('UPDATE stand_in SET ending = FALSE');
      await person('adm-sso', { role: 'super-admin', org: 'org-y', password: 'SSO_MANAGED_ACCOUNT' });
      const { error, administrators } = await refused('administrator_without_password');
      assert.match(error, /adm-sso/);
      assert.deepStrictEqual(administrators, ['adm-sso']);
      await pool.query("UPDATE users SET password_hash = $1 WHERE id = 'adm-sso'", [await bcrypt.hash('another-1', 4)]);
      assert.strictEqual((await erase('global', 'global')).status, 200);
    });

    it('lets nobody add a row behind its back', async () => {
      await network();
      const connect = pool.connect.bind(pool);
      let refused;
      pool.connect = async (answer) => {
        if (answer) return connect(answer);
        const client = await connect();
        const query = client.query.bind(client);
        const release = client.release.bind(client);
        client.query = async (...statement) => {
          // After everything was emptied, before the commit.
          if (/SET initiator_comment = NULL/.test(statement[0])) {
            const other = await connect();
            await other.query("SET lock_timeout = '150ms'");
            refused = await other
              .query("INSERT INTO organizations (id, name, slug) VALUES ('org-late', 'Late', 'late')")
              .catch((err) => err.code);
            other.release(true);
          }
          return query(...statement);
        };
        client.release = (err) => {
          Object.assign(client, { query, release });
          return release(err);
        };
        return client;
      };
      try {
        assert.strictEqual((await erase('global', 'global')).status, 200);
      } finally {
        pool.connect = connect;
      }
      assert.strictEqual(refused, '55P03');
    });

    it('changes nothing when the power goes in the middle, and can be approved again', async () => {
      await network();
      await device('node-x', 'org-x', 'usr-only-x');
      await rows(
        "INSERT INTO invitations (id, organization_id, token_hash, code_hash, role) VALUES ('i', 'org-x', $1, $2, 'admin')",
        ['a'.repeat(64), 'b'.repeat(64)]
      );
      const pictureOf = async () => {
        const picture = {};
        for (const table of [...ERASED, ...ERASED_LAST])
          picture[table] = await rows(`SELECT * FROM ${table} ORDER BY 1`);
        return picture;
      };
      const { id } = await CryptoShreddingService.requestDestruction({
        targetType: 'global',
        targetId: 'global',
        initiatorUserId: 'adm-one'
      });
      await settleAuditWrites();
      const earlier = await pictureOf();
      const connect = pool.connect.bind(pool);
      let statements = 0;
      /** Cuts the connection of the erasure before its `at`-th statement. */
      const approve = async (at) => {
        statements = 0;
        pool.connect = async (answer) => {
          // pool.query takes one of its own, with a callback.
          if (answer) return connect(answer);
          const client = await connect();
          const query = client.query.bind(client);
          const release = client.release.bind(client);
          const { rows: pid } = await query('SELECT pg_backend_pid() AS pid');
          client.once('error', () => {});
          client.query = async (...statement) => {
            if (++statements === at) await pool.query('SELECT pg_terminate_backend($1)', [pid[0].pid]);
            return query(...statement);
          };
          client.release = (err) => {
            client.query = query;
            client.release = release;
            return release(err ?? statements >= at);
          };
          return client;
        };
        try {
          return await CryptoShreddingService.approveAndExecuteDestruction(id, 'adm-two', 'agreed');
        } finally {
          pool.connect = connect;
        }
      };
      let cuts = 0;
      for (let at = 12; ; at += 17) {
        try {
          await approve(at);
          break;
        } catch (err) {
          assert.match(err.message, /terminat|connection|not queryable/i);
          cuts++;
          assert.deepStrictEqual(await pictureOf(), earlier, `cut before statement ${at}`);
        }
      }
      assert.ok(cuts >= 6, `${cuts} cuts in ${statements} statements`);
      assert.strictEqual(await count('invitations'), 0);
      assert.deepStrictEqual(await rows('SELECT status FROM nuke_authorizations'), [{ status: 'executed' }]);
    });

    it('waits for whoever is writing, and then leaves nothing of it', async () => {
      await network();
      const other = await pool.connect();
      await other.query('BEGIN');
      await other.query(
        "INSERT INTO preauth_keys (id, key_hash, key_prefix, owner_id, organization_id) VALUES ('late', 'h', 'p', 'usr-only-x', 'org-x')"
      );
      const erasing = erase('global', 'global');
      await new Promise((resolve) => setTimeout(resolve, 600));
      await other.query('COMMIT');
      other.release();
      assert.strictEqual((await erasing).status, 200);
      assert.strictEqual(await count('preauth_keys'), 0);
    });

    it('keeps the log for the platform, with who did it and why, and shows nobody else what came before', async () => {
      await network();
      await pool.query(
        "INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden) VALUES ('cmp-h', 'org-x', 'H', 'h', '100.70.0.0/24', TRUE)"
      );
      await device('node-hidden', 'org-x', 'usr-only-x', 'cmp-h');
      const { recordAuditEvent } = require('../utils/audit');
      const client = await pool.connect();
      for (const target of ['node-hidden', 'node-plain']) {
        await client.query('BEGIN');
        await recordAuditEvent(client, {
          eventType: 'NODE_UPDATE',
          organizationId: 'org-default',
          targetId: target,
          targetType: 'node',
          message: `Node ${target} changed`
        });
        await client.query('COMMIT');
      }
      client.release();
      assert.strictEqual((await erase('global', 'global')).status, 200);

      const log = (await as(await tokenOf('adm-one'), 'get', '/api/stats/audit-logs?limit=500')).body.audit_logs;
      const entry = log.find((one) => one.event_type === 'GLOBAL_CRYPTO_SHREDDED');
      assert.strictEqual(entry.details.reason, 'we close');
      assert.strictEqual(entry.details.approval, 'agreed');
      assert.deepStrictEqual(entry.details.organizations.map((one) => one.name).sort(), [
        'Default Organization',
        'Home Y',
        'Studio X'
      ]);
      assert.ok(log.some((one) => one.target_id === 'node-plain'));
      assert.ok(!log.some((one) => one.target_id === 'node-hidden'), 'what was hidden is not told now that it is gone');

      await person('usr-new', { org: 'org-default', member: [['org-default', 'owner']] });
      const theirs = (await as(await tokenOf('usr-new'), 'get', '/api/stats/audit-logs?limit=500')).body.audit_logs;
      assert.ok(Array.isArray(theirs));
      assert.ok(!theirs.some((one) => one.target_id === 'node-plain'), 'that was another organisation of this name');
    });
  });

  describe('of one organisation', () => {
    /** Tables with a column for an organisation that go on naming it, and why. */
    const NAME_IT = ['audit_events', 'revoked_keys', 'organizations', 'organization_keys'];
    const columnsOfOrganizations = () =>
      rows(`SELECT c.table_name AS "table", c.column_name AS name FROM information_schema.columns c
              JOIN information_schema.tables t USING (table_schema, table_name)
             WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.column_name LIKE '%organization\\_id'
               AND c.data_type LIKE 'character%'`);

    it('leaves no row of it, and the other one whole', async () => {
      await network();
      await device('node-y', 'org-y', 'usr-only-y');
      const y = await count("nodes WHERE organization_id = 'org-y'");
      await device('node-x', 'org-x', 'usr-only-x');
      const columns = await columnsOfOrganizations();
      const tables = columns
        .map((one) => one.table)
        .filter((table) => !['audit_events', 'organization_modules', 'organization_keys'].includes(table));
      const own = Object.fromEntries(
        columns.map(({ table, name }) => [table, { ...OWN[table], [name]: OWN[table]?.[name] ?? 'org-x' }])
      );
      const wanted = [...new Set([...tables, 'users', 'nodes', 'access_groups', 'compartments'])];
      own.service_grants = OWN.service_grants;
      for (const id of ['users', 'nodes', 'services']) own[id] = { ...OWN[id], organization_id: 'org-x' };
      const without = await fillTables(pool, { tables: wanted, own });
      assert.deepStrictEqual(
        Object.keys(without).filter((table) => table !== 'server_watch'),
        []
      );
      await pool.query('UPDATE organization_legal_holds SET active = FALSE');
      await pool.query("UPDATE users SET status = 'active'");

      const done = await erase('organization', 'org-x');
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      for (const { table, name } of columns) {
        if (NAME_IT.includes(table)) continue;
        assert.strictEqual(await count(`${table} WHERE ${name} = 'org-x'`), 0, `${table}.${name}`);
      }
      const [left] = await rows("SELECT name, slug, destroyed_at FROM organizations WHERE id = 'org-x'");
      assert.deepStrictEqual([left.name, left.slug], ['Erased organization', 'org-x']);
      assert.ok(left.destroyed_at);
      assert.strictEqual(await count("nodes WHERE organization_id = 'org-y'"), y);
      const list = await as(await tokenOf('adm-one'), 'get', '/api/organizations');
      assert.ok(!JSON.stringify(list.body).includes('org-x'));
    });

    it('gives nobody of it what belongs to another one, and counts no devices', async () => {
      await network();
      await person('usr-boss', { org: 'org-x', member: [['org-x', 'admin'], ['org-default']] });
      await device('node-in-y', 'org-y', 'usr-only-x');
      await pool.query("UPDATE nodes SET role = 'EXIT_BRIDGE' WHERE id = 'node-in-y'");
      await pool.query("UPDATE memberships SET role = 'member' WHERE organization_id = 'org-y'");
      const done = await erase('organization', 'org-x', { approves: 'usr-boss' });
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      const [{ role }] = await rows(
        "SELECT u.role FROM nodes n JOIN users u ON u.id = n.user_id WHERE n.id = 'node-in-y'"
      );
      assert.strictEqual(role, 'super-admin');
      // A number of devices would tell of hidden ones.
      const [{ metadata }] = await rows(
        "SELECT metadata_json::text AS metadata FROM audit_events WHERE event_type = 'ORG_CRYPTO_SHREDDED'"
      );
      for (const said of [metadata, JSON.stringify(done.body)]) assert.doesNotMatch(said, /nodes/);
    });

    it('deletes who belongs to no other, and the others go on with their second factor', async () => {
      await network();
      // What somebody runs in the other organisation is not lost with their account.
      await device('node-in-y', 'org-y', 'usr-only-x');
      await pool.query("UPDATE nodes SET role = 'EXIT_BRIDGE' WHERE id = 'node-in-y'");
      const old = await tokenOf('usr-both');
      const done = await erase('organization', 'org-x');
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.strictEqual(done.body.shredResult.accounts_deleted, 1);

      assert.deepStrictEqual(
        await rows(
          "SELECT id, organization_id, status FROM users WHERE id IN ('adm-one', 'adm-two', 'usr-only-x', 'usr-both', 'usr-only-y') ORDER BY id"
        ),
        [
          { id: 'adm-one', organization_id: 'org-default', status: 'active' },
          { id: 'adm-two', organization_id: 'org-default', status: 'active' },
          { id: 'usr-both', organization_id: 'org-y', status: 'active' },
          { id: 'usr-only-y', organization_id: 'org-y', status: 'active' }
        ]
      );
      assert.deepStrictEqual(await rows("SELECT user_id FROM nodes WHERE id = 'node-in-y'"), [{ user_id: 'usr-both' }]);
      assert.strictEqual((await as(old, 'get', '/api/auth/me')).status, 401);
      for (const id of ['adm-one', 'adm-two', 'usr-both']) {
        const entered = await signIn(id);
        assert.strictEqual(entered.status, 200, `${id}: ${JSON.stringify(entered.body)}`);
      }
    });

    it('begins the organisation of the server again, empty, because the server needs one', async () => {
      await network();
      await person('usr-home', { org: 'org-default', member: [['org-default', 'owner']] });
      await device('node-home', 'org-default', 'usr-home');
      const done = await erase('organization', 'org-default');
      assert.strictEqual(done.status, 200, JSON.stringify(done.body));
      assert.deepStrictEqual(await rows("SELECT name, destroyed_at FROM organizations WHERE id = 'org-default'"), [
        { name: 'Default Organization', destroyed_at: null }
      ]);
      assert.strictEqual(await count("nodes WHERE organization_id = 'org-default'"), 0);
      assert.strictEqual(await count("users WHERE id = 'usr-home'"), 0);
      assert.strictEqual((await signIn('adm-one')).status, 200);
    });
  });

  it('a second factor goes along when somebody is moved to their other organisation', async () => {
    await network();
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('m2', 'adm-two', 'org-x', 'owner')"
    );
    await MemberRemoval.removeMember('org-x', 'usr-both', { id: 'adm-two', role: 'super-admin' });
    assert.deepStrictEqual(await rows("SELECT organization_id FROM users WHERE id = 'usr-both'"), [
      { organization_id: 'org-y' }
    ]);
    assert.strictEqual((await signIn('usr-both')).status, 200);
  });
});
