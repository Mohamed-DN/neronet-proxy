const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');

const FLEET_TOKEN = crypto.randomBytes(24).toString('hex');
process.env.SOVEREIGN_REGISTRATION_TOKEN = FLEET_TOKEN;

const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { createApp } = require('../server');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const DeviceAdmission = require('../services/DeviceAdmission');
const PreAuthKeyService = require('../services/PreAuthKeyService');
const { settleAuditWrites } = require('../utils/audit');

/**
 * ADR 0045: a device that joins with a pre-auth key waits for an administrator, its key can expire, and neither
 * can be undone by the routes that lift a quarantine or can lock the owner out.
 */
const DAY = 86_400_000;
const ORG = 'org-admission';
const OTHER = 'org-admission-other';

describe('Device admission', () => {
  let helper;
  let pool;
  let app;
  const token = {};

  const api = (method, path, who, body) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token[who]}`).send(body);

  async function mint(body = {}) {
    const res = await api('post', '/preauth-keys', 'admin', body);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }

  const body = (key, extra = {}) => ({
    public_key_hex: key,
    role: 'CLIENT_ORIGIN',
    endpoints: [],
    client_version: '4.0.0',
    capability: { enabled: true },
    ...extra
  });

  /** Enrol a new device with a fresh pre-auth key; returns its id, public key and credential. */
  async function join({ preApproved, role } = {}) {
    const minted = await mint(preApproved === undefined ? {} : { pre_approved: preApproved });
    const key = nodeKey();
    const res = await register(app, body(key, { preauth_key: minted.secret, ...(role ? { role } : {}) }));
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return { id: res.body.assigned_node_id, key, credential: res.body.credential, ip: res.body.overlay_ipv4 };
  }

  const comeBack = (node, extra) => register(app, body(node.key, extra));

  const control = (path, node, extra = {}) =>
    request(app)
      .post(`/v4/control${path}`)
      .set('Authorization', `Bearer ${node.credential}`)
      .send({ node_id: node.id, ...extra });
  const beat = (node) => control('/heartbeat', node);
  const netmap = (node) => control('/netmap', node, { version: 0 });

  const row = async (id) => (await pool.query('SELECT * FROM nodes WHERE id = $1', [id])).rows[0];
  const set = (id, sql, params = []) => pool.query(`UPDATE nodes SET ${sql} WHERE id = $1`, [id, ...params]);

  async function sees(viewer, other) {
    const res = await netmap(viewer);
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    return (res.body.netmap?.peers ?? res.body.peers ?? []).some((p) => p.node_id === other.id);
  }

  before(async () => {
    helper = await setupTestDatabase();
    pool = helper.pool;
    app = createApp();
    for (const org of [ORG, OTHER]) {
      await pool.query(
        "INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1::text, $1::text, $1::text, 'open')",
        [org]
      );
    }
    const people = { admin: 'admin', network: 'network_admin', member: 'member', auditor: 'auditor' };
    for (const [name, role] of Object.entries(people)) {
      const id = `usr-adm-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id)
         VALUES ($1::text, $1::text, $1::text || '@example.test', 'x', 'user', $2)`,
        [id, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-adm-${name}`,
        id,
        ORG,
        role
      ]);
      token[name] = await issueConsoleTestToken(
        { id, username: id, role: 'user', organization_id: ORG, org_role: role },
        { expiresIn: '15m' }
      );
    }
    await pool.query(
      `INSERT INTO users (id, username, email, password_hash, role, organization_id)
       VALUES ('usr-adm-foreign', 'usr-adm-foreign', 'foreign@example.test', 'x', 'user', $1)`,
      [OTHER]
    );
    await pool.query(
      "INSERT INTO memberships (id, user_id, organization_id, role) VALUES ('mem-adm-foreign', 'usr-adm-foreign', $1, 'owner')",
      [OTHER]
    );
    token.foreign = await issueConsoleTestToken(
      { id: 'usr-adm-foreign', username: 'usr-adm-foreign', role: 'user', organization_id: OTHER, org_role: 'owner' },
      { expiresIn: '15m' }
    );
  });

  after(async () => {
    if (helper) await helper.cleanup();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM nodes WHERE organization_id = $1', [ORG]);
    await pool.query(
      'UPDATE organizations SET require_device_approval = TRUE, device_key_lifetime_days = 180 WHERE id = $1',
      [ORG]
    );
  });

  describe('approval', () => {
    it('holds a device that joins with an ordinary key and keeps it out of every netmap', async () => {
      const peer = await join({ preApproved: true });
      const held = await join();

      const stored = await row(held.id);
      assert.strictEqual(stored.admission_hold, 'pending_approval');
      assert.strictEqual(stored.is_quarantined, true);

      for (const call of [beat, netmap]) {
        const res = await call(held);
        assert.strictEqual(res.status, 403);
        assert.strictEqual(res.body.code, 'awaiting_approval');
      }
      assert.strictEqual(await sees(peer, held), false);
    });

    it('lets the device in on approval, with the credential and address it already has', async () => {
      const peer = await join({ preApproved: true });
      const held = await join();
      const before = await netmap(peer);

      const res = await api('post', `/nodes/${held.id}/approve`, 'admin');
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.node.admission_hold, null);
      assert.strictEqual(res.body.node.is_quarantined, false);
      assert.strictEqual(res.body.node.quarantine_reason, null);
      assert.strictEqual(res.body.node.overlay_ipv4, held.ip);

      assert.strictEqual((await beat(held)).status, 200);
      assert.strictEqual(await sees(peer, held), true);
      assert.strictEqual(await sees(held, peer), true);
      const version = (r) => Number(r.body.netmap?.version ?? r.body.version ?? r.body.netmap_version);
      assert.ok(version(await netmap(peer)) > version(before), 'peers must be told to fetch again');

      const again = await api('post', `/nodes/${held.id}/approve`, 'admin');
      assert.strictEqual(again.status, 409);
      assert.strictEqual(again.body.code, 'not_awaiting_approval');
    });

    it('does not hold a device that joins with a pre-approved key, the fleet token or the bootstrap key', async () => {
      const preApproved = await join({ preApproved: true });
      assert.strictEqual((await beat(preApproved)).status, 200);

      const fleet = await register(app, body(nodeKey()), { token: FLEET_TOKEN });
      assert.strictEqual(fleet.status, 200);
      assert.strictEqual((await row(fleet.body.assigned_node_id)).admission_hold, null);

      const secret = `nnk1_${crypto.randomBytes(16).toString('hex')}`;
      const admin = (await pool.query("SELECT id FROM users WHERE role = 'super-admin' LIMIT 1")).rows[0].id;
      await PreAuthKeyService.ensureBootstrapKey(secret, admin);
      // As stored by a version that knew no approval.
      await pool.query("UPDATE preauth_keys SET pre_approved = FALSE WHERE id = 'pak_bootstrap_admin'");
      await PreAuthKeyService.ensureBootstrapKey(secret, admin);
      const boot = await register(app, body(nodeKey(), { preauth_key: secret }));
      assert.strictEqual(boot.status, 200);
      assert.strictEqual((await row(boot.body.assigned_node_id)).admission_hold, null);
    });

    it('makes keys that need approval unless pre_approved is exactly true', async () => {
      assert.strictEqual((await mint()).pre_approved, false);
      assert.strictEqual((await mint({ pre_approved: true })).pre_approved, true);
      assert.strictEqual((await api('post', '/preauth-keys', 'admin', { pre_approved: 'true' })).status, 400);
      assert.strictEqual((await api('post', '/preauth-keys', 'member', { pre_approved: true })).status, 403);
      const listed = await api('get', '/preauth-keys', 'admin');
      assert.ok(listed.body.keys.every((k) => typeof k.pre_approved === 'boolean'));
    });

    it('takes a decision only from someone who runs the organisation', async () => {
      const held = await join();
      await set(held.id, "user_id = 'usr-adm-member'");
      for (const action of ['approve', 'reject']) {
        assert.strictEqual((await api('post', `/nodes/${held.id}/${action}`, 'member')).status, 403);
        assert.strictEqual((await api('post', `/nodes/${held.id}/${action}`, 'auditor')).status, 403);
        assert.strictEqual((await api('post', `/nodes/${held.id}/${action}`, 'foreign')).status, 404);
      }
      assert.strictEqual((await row(held.id)).admission_hold, 'pending_approval');
      assert.strictEqual((await api('post', `/nodes/${held.id}/approve`, 'network')).status, 200);
    });

    it('is not undone by any route that lifts a quarantine', async () => {
      const held = await join();
      const attempts = [
        ['put', `/nodes/${held.id}`, { status: 'active' }],
        ['post', `/nodes/${held.id}/unquarantine`, {}],
        ['post', `/nodes/${held.id}/action`, { action: 'lift_quarantine' }]
      ];
      for (const [method, path, sent] of attempts) {
        const res = await api(method, path, 'admin', sent);
        assert.strictEqual(res.status, 409, `${path}: ${JSON.stringify(res.body)}`);
        assert.strictEqual(res.body.code, 'awaiting_admission');
      }
      await assert.rejects(require('../services/RiskEngine').attestNode(held.id, { id: 'usr-adm-admin' }), {
        status: 409
      });
      // The database holds the line by itself, for a writer that asks nobody.
      await set(held.id, 'is_quarantined = FALSE, quarantine_reason = NULL, is_healthy = TRUE');
      const stored = await row(held.id);
      assert.strictEqual(stored.is_quarantined, true);
      assert.strictEqual(stored.quarantine_reason, 'admission:pending_approval');
      assert.strictEqual((await beat(held)).status, 403);
    });

    it('keeps a block that was put on a waiting device, whichever is lifted first', async () => {
      const block = {
        'POST quarantine': (id) => api('post', `/nodes/${id}/quarantine`, 'admin', { reason: 'lost' }),
        'POST action': (id) => api('post', `/nodes/${id}/action`, 'admin', { action: 'quarantine' }),
        'PUT status': (id) => api('put', `/nodes/${id}`, 'admin', { status: 'quarantined' }),
        'a reserved reason': (id) =>
          api('post', `/nodes/${id}/quarantine`, 'admin', { reason: 'admission:pending_approval' })
      };
      for (const [name, put] of Object.entries(block)) {
        const held = await join();
        assert.strictEqual((await put(held.id)).status, 200, name);
        const approved = await api('post', `/nodes/${held.id}/approve`, 'admin');
        assert.strictEqual(approved.status, 200, name);
        assert.strictEqual(approved.body.node.is_quarantined, true, name);
        assert.strictEqual(approved.body.node.admission_hold, null, name);
      }

      const held = await join();
      await block['POST quarantine'](held.id);
      const lifted = await api('post', `/nodes/${held.id}/unquarantine`, 'admin');
      assert.strictEqual(lifted.status, 200);
      assert.strictEqual(lifted.body.result.admission_hold, 'pending_approval');
      assert.strictEqual(lifted.body.result.is_quarantined, true);
      assert.strictEqual((await row(held.id)).admission_hold, 'pending_approval');
    });

    it('keeps a refused device out, and lets an administrator change their mind', async () => {
      const held = await join();
      const res = await api('post', `/nodes/${held.id}/reject`, 'admin');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.node.admission_hold, 'rejected');
      assert.strictEqual((await beat(held)).body.code, 'device_rejected');

      const plain = await comeBack(held);
      assert.strictEqual(plain.status, 403);
      assert.strictEqual(plain.body.code, 'device_rejected');
      const other = await mint({ pre_approved: true });
      assert.strictEqual((await comeBack(held, { preauth_key: other.secret })).status, 403);
      const spent = await pool.query('SELECT used_count FROM preauth_keys WHERE id = $1', [other.id]);
      assert.strictEqual(spent.rows[0].used_count, 0, 'a refused device must not use up a key');

      assert.strictEqual((await api('post', `/nodes/${held.id}/reject`, 'admin')).body.code, 'already_rejected');
      assert.strictEqual((await api('post', `/nodes/${held.id}/approve`, 'admin')).status, 200);
      assert.strictEqual((await beat(held)).status, 200);
    });

    it('gives nothing to the key of a device that was added in the console', async () => {
      const added = nodeKey();
      const mesh = await api('post', '/nodes', 'admin', {
        name: 'added by hand',
        role: 'CLIENT_ORIGIN',
        public_key: added
      });
      assert.strictEqual(mesh.status, 201, JSON.stringify(mesh.body));
      const profileKey = nodeKey();
      const profile = await join({ preApproved: true });
      await set(profile.id, "public_key = $2, device_kind = 'profile'", [profileKey]);
      for (const key of [added, profileKey]) {
        for (const extra of [{}, { preauth_key: (await mint({ pre_approved: true })).secret }]) {
          const res = await register(app, body(key, extra));
          assert.strictEqual(res.status, 403, JSON.stringify(res.body));
          assert.strictEqual(res.body.credential, undefined);
        }
      }
    });

    it('lets a device approved days after it joined come back with the key it spent', async () => {
      const minted = await mint();
      const key = nodeKey();
      const joined = await register(app, body(key, { preauth_key: minted.secret }));
      const id = joined.body.assigned_node_id;
      await pool.query("UPDATE node_credentials SET expires_at = NOW() - INTERVAL '1 day' WHERE node_id = $1", [id]);
      await pool.query("UPDATE preauth_keys SET expires_at = NOW() - INTERVAL '1 day' WHERE id = $1", [minted.id]);
      const waiting = await register(app, body(key, { preauth_key: minted.secret }));
      assert.strictEqual(waiting.status, 200, JSON.stringify(waiting.body));
      assert.strictEqual((await row(id)).admission_hold, 'pending_approval', 'a spent key admits nobody');

      assert.strictEqual((await api('post', `/nodes/${id}/approve`, 'admin')).status, 200);
      const back = await register(app, body(key, { preauth_key: minted.secret }));
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
      assert.strictEqual((await beat({ id, credential: back.body.credential })).status, 200);
    });

    it('does not readmit an expired device with a pre-approved key that is spent', async () => {
      const minted = await mint({ pre_approved: true });
      const key = nodeKey();
      const id = (await register(app, body(key, { preauth_key: minted.secret }))).body.assigned_node_id;
      await set(
        id,
        "admission_hold = 'key_expired', is_quarantined = TRUE, quarantine_reason = 'admission:key_expired'"
      );
      await register(app, body(key, { preauth_key: minted.secret }));
      assert.strictEqual((await row(id)).admission_hold, 'key_expired');
    });

    it('does not let a member remove a blocked device by the revoke route either', async () => {
      const held = await join();
      await set(held.id, "user_id = 'usr-adm-member'");
      await api('post', `/nodes/${held.id}/reject`, 'admin');
      const res = await api('post', `/nodes/${held.id}/revoke`, 'member', {});
      assert.strictEqual(res.status, 409, JSON.stringify(res.body));
      assert.strictEqual(res.body.code, 'device_blocked');
      assert.ok(await row(held.id));
      assert.strictEqual((await api('post', `/nodes/${held.id}/revoke`, 'admin', {})).status, 200);
    });

    it('does not renew a credential that was revoked after the request came in', async () => {
      const node = await join({ preApproved: true });
      const { checkAndRotateCredential } = require('../services/NodeCredentialService');
      const live = (
        await pool.query(
          "UPDATE node_credentials SET expires_at = NOW() + INTERVAL '1 hour' WHERE node_id = $1 RETURNING id",
          [node.id]
        )
      ).rows[0].id;
      await pool.query('UPDATE node_credentials SET revoked_at = NOW() WHERE id = $1', [live]);
      assert.deepStrictEqual(await checkAndRotateCredential(live, node.id), { rotated: false });
      await pool.query('UPDATE node_credentials SET revoked_at = NULL WHERE id = $1', [live]);
      const results = await Promise.all([1, 2, 3].map(() => checkAndRotateCredential(live, node.id)));
      assert.strictEqual(results.filter((r) => r.rotated).length, 1, 'one credential buys one other');
    });

    it('refuses to refuse a device that is already admitted', async () => {
      const node = await join({ preApproved: true });
      const res = await api('post', `/nodes/${node.id}/reject`, 'admin');
      assert.strictEqual(res.status, 409);
      assert.strictEqual((await beat(node)).status, 200);
    });

    it('still waits after registering again, unless with a new pre-approved key', async () => {
      const held = await join();
      const back = await comeBack(held);
      assert.strictEqual(back.status, 200);
      assert.strictEqual((await row(held.id)).admission_hold, 'pending_approval');

      const ordinary = await mint();
      assert.strictEqual((await comeBack(held, { preauth_key: ordinary.secret })).status, 200);
      assert.strictEqual((await row(held.id)).admission_hold, 'pending_approval');

      const good = await mint({ pre_approved: true });
      const admitted = await comeBack(held, { preauth_key: good.secret });
      assert.strictEqual(admitted.status, 200);
      assert.strictEqual((await beat({ ...held, credential: admitted.body.credential })).status, 200);
    });

    it('does not count a waiting device as a block on its owner, and a refused one as such', async () => {
      const held = await join();
      await set(held.id, "user_id = 'usr-adm-member'");
      const add = () =>
        api('post', '/devices/profile', 'member', {
          name: 'phone',
          public_key: crypto.randomBytes(32).toString('base64'),
          preshared_key: crypto.randomBytes(32).toString('base64')
        });
      assert.notStrictEqual((await add()).body.code, 'owner_has_blocked_device');
      await api('post', `/nodes/${held.id}/reject`, 'admin');
      assert.strictEqual((await add()).body.code, 'owner_has_blocked_device');
      const removal = await api('delete', `/nodes/${held.id}`, 'member');
      assert.strictEqual(removal.body.code, 'device_blocked');
      // Nor may the owner replace the reason of the block with one that does not count.
      const masked = await api('post', `/nodes/${held.id}/quarantine`, 'member', { reason: 'mine' });
      assert.strictEqual(masked.status, 409);

      const waiting = await join();
      await set(waiting.id, "user_id = 'usr-adm-member'");
      assert.strictEqual((await api('delete', `/nodes/${waiting.id}`, 'member')).status, 200);
    });

    it('can be switched off by the organisation, and only by those who run it', async () => {
      const off = { require_device_approval: false };
      assert.strictEqual((await api('put', `/organizations/${ORG}`, 'member', off)).status, 403);
      assert.strictEqual(
        (await api('put', `/organizations/${ORG}`, 'admin', { require_device_approval: 'no' })).status,
        400
      );
      const res = await api('put', `/organizations/${ORG}`, 'admin', off);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.organization.require_device_approval, false);
      assert.strictEqual((await row((await join()).id)).admission_hold, null);
    });

    it('can be approved from the server itself when the console is out of reach', async () => {
      const { run } = require('../scripts/device-admission');
      const held = await join();
      const lines = [];
      assert.strictEqual(await run(['list'], (l) => lines.push(l)), 0);
      assert.ok(lines.some((l) => l.includes(held.id) && l.includes('pending_approval')));
      assert.strictEqual(await run(['approve', held.id], () => {}), 0);
      assert.strictEqual((await beat(held)).status, 200);
      await assert.rejects(
        run(['approve', 'pk_nothere'], () => {}),
        { code: 'node_not_found' }
      );
      assert.strictEqual(await run([], () => {}), 2);
    });

    it('writes who decided what, and shows the fingerprint to compare', async () => {
      const held = await join();
      const res = await api('post', `/nodes/${held.id}/approve`, 'admin');
      const digest = crypto.createHash('sha256').update(Buffer.from(held.key, 'hex')).digest('hex');
      assert.strictEqual(
        res.body.node.key_fingerprint,
        digest.slice(0, 32).match(/.{4}/g).join('-'),
        'the console and the device must show the same text'
      );
      await settleAuditWrites();
      const events = await pool.query(
        'SELECT event_type, actor_user_id FROM audit_events WHERE target_id = $1 ORDER BY id',
        [held.id]
      );
      const types = events.rows.map((e) => e.event_type);
      assert.ok(types.includes('NODE_AWAITS_APPROVAL') && types.includes('NODE_APPROVE'), types.join());
      assert.strictEqual(events.rows.find((e) => e.event_type === 'NODE_APPROVE').actor_user_id, 'usr-adm-admin');
    });
  });

  describe('expiry', () => {
    const yesterday = () => new Date(Date.now() - DAY);
    const longUp = { upSince: Date.now() - 7 * DAY };

    it('leaves a device enrolled before the update alone, for ever', async () => {
      const id = 'pk_beforeupdate0001';
      await pool.query(
        `INSERT INTO nodes (id, user_id, name, role, public_key, overlay_ipv4, overlay_ipv6, organization_id, is_healthy,
                            last_heartbeat)
         VALUES ($1, 'usr-adm-admin', 'old', 'CLIENT_ORIGIN', $2, '100.64.9.9', 'fd00::9:9', $3, TRUE,
                 NOW() - INTERVAL '3 years')`,
        [id, nodeKey(), ORG]
      );
      const stored = await row(id);
      assert.strictEqual(stored.admission_hold, null);
      assert.strictEqual(stored.key_expires_at, null);
      assert.strictEqual(stored.is_quarantined, false);
      assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), []);
    });

    it('moves the expiry forward while the device is heard from', async () => {
      const node = await join({ preApproved: true });
      const first = await row(node.id);
      assert.ok(Math.abs(first.key_expires_at - (Date.now() + 180 * DAY)) < 60_000);
      await set(node.id, "key_expires_at = NOW() + INTERVAL '3 days'");
      assert.strictEqual((await beat(node)).status, 200);
      assert.ok((await row(node.id)).key_expires_at > new Date(Date.now() + 179 * DAY));
    });

    it('holds a device silent for its whole lifetime, and approval brings it back at the same address', async () => {
      const peer = await join({ preApproved: true });
      const node = await join({ preApproved: true });
      assert.strictEqual(await sees(peer, node), true);
      await set(node.id, 'key_expires_at = $2', [yesterday()]);

      assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), [node.id]);
      assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), []);
      assert.strictEqual(await sees(peer, node), false);
      assert.strictEqual((await beat(node)).body.code, 'device_key_expired');
      const revoked = await pool.query('SELECT 1 FROM revoked_keys WHERE node_id = $1', [node.id]);
      assert.strictEqual(revoked.rowCount, 0, 'an expired key is not a revoked one');

      const res = await api('post', `/nodes/${node.id}/approve`, 'admin');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.node.overlay_ipv4, node.ip);
      assert.ok(new Date(res.body.node.key_expires_at) > new Date(Date.now() + 179 * DAY));
      assert.strictEqual((await beat(node)).status, 200);
      assert.strictEqual(await sees(peer, node), true);
    });

    it('expires nothing by silence just after the control plane itself was away', async () => {
      const node = await join({ preApproved: true });
      await set(node.id, 'key_expires_at = $2', [yesterday()]);
      assert.deepStrictEqual(await DeviceAdmission.sweepExpired({ upSince: Date.now() - 60_000 }), []);
      assert.strictEqual((await beat(node)).status, 200, 'the device comes back first and renews');
      assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), []);
    });

    it('never expires by silence a node that others connect through', async () => {
      const exit = await join({ preApproved: true, role: 'EXIT_BRIDGE' });
      const gateway = await join({ preApproved: true });
      await set(gateway.id, "profile_gateway_endpoint = 'gw.example.test:51820', key_auto_renew = FALSE");
      for (const node of [exit, gateway]) await set(node.id, 'key_expires_at = $2', [yesterday()]);
      assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), []);
      assert.strictEqual((await beat(gateway)).status, 200);
    });

    it('enforces a date an administrator set at once, although the device is in use', async () => {
      const node = await join({ preApproved: true });
      const at = new Date(Date.now() + DAY).toISOString();
      const res = await api('put', `/nodes/${node.id}/key-expiry`, 'admin', { expires_at: at });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      assert.strictEqual(res.body.node.key_expires_at, at);
      assert.strictEqual(res.body.node.key_auto_renew, false);
      assert.strictEqual((await beat(node)).status, 200);
      assert.strictEqual((await row(node.id)).key_expires_at.toISOString(), at, 'a fixed date does not move');

      await set(node.id, 'key_expires_at = $2', [yesterday()]);
      assert.strictEqual((await beat(node)).body.code, 'device_key_expired');
      assert.strictEqual((await comeBack(node)).status, 200);
      assert.strictEqual((await row(node.id)).admission_hold, 'key_expired');
    });

    it('checks what an administrator asks for', async () => {
      const node = await join({ preApproved: true });
      const path = `/nodes/${node.id}/key-expiry`;
      for (const bad of [
        {},
        { expires_at: 'soon' },
        { expires_at: yesterday().toISOString() },
        { lifetime_days: 0 },
        { lifetime_days: 1.5 },
        { lifetime_days: 99999 },
        { lifetime_days: 3, expires_at: null }
      ]) {
        assert.strictEqual((await api('put', path, 'admin', bad)).status, 400, JSON.stringify(bad));
      }
      assert.strictEqual((await api('put', path, 'foreign', { expires_at: null })).status, 404);
      assert.strictEqual((await api('put', path, 'auditor', { expires_at: null })).status, 403);
      const never = await api('put', path, 'admin', { expires_at: null });
      assert.strictEqual(never.body.node.key_expires_at, null);
      const renewing = await api('put', path, 'admin', { lifetime_days: 30 });
      assert.strictEqual(renewing.body.node.key_auto_renew, true);
      await set(node.id, "profile_gateway_endpoint = 'gw.example.test:51820'");
      assert.strictEqual((await api('put', path, 'admin', { lifetime_days: 30 })).status, 409);
    });

    it('can be switched off for the whole server', async () => {
      const node = await join({ preApproved: true });
      await set(node.id, 'key_expires_at = $2, key_auto_renew = FALSE', [yesterday()]);
      process.env.SOVEREIGN_DEVICE_KEY_EXPIRY = 'off';
      try {
        assert.deepStrictEqual(await DeviceAdmission.sweepExpired(longUp), []);
        assert.strictEqual((await beat(node)).status, 200);
      } finally {
        delete process.env.SOVEREIGN_DEVICE_KEY_EXPIRY;
      }
    });

    it('follows the lifetime the organisation chose', async () => {
      const put = (value) => api('put', `/organizations/${ORG}`, 'admin', { device_key_lifetime_days: value });
      for (const bad of [0, -1, 1.5, '30', 99999]) assert.strictEqual((await put(bad)).status, 400, String(bad));
      assert.strictEqual((await put(null)).status, 200);
      assert.strictEqual((await row((await join({ preApproved: true })).id)).key_expires_at, null);
      assert.strictEqual((await put(30)).status, 200);
      assert.ok((await row((await join({ preApproved: true })).id)).key_expires_at < new Date(Date.now() + 31 * DAY));
    });

    it('renews a lifetime of one day before it runs out', async () => {
      const node = await join({ preApproved: true });
      const left = (hours) =>
        set(
          node.id,
          'key_lifetime_days = 1, key_auto_renew = TRUE, key_expires_at = NOW() + make_interval(hours => $2)',
          [hours]
        );
      const hours = async () => ((await row(node.id)).key_expires_at.getTime() - Date.now()) / 3_600_000;
      await left(17);
      assert.strictEqual((await beat(node)).status, 200);
      assert.ok((await hours()) > 23, `${await hours()} h left`);
      await left(20);
      await beat(node);
      assert.ok((await hours()) < 21, 'not at every beat');
    });

    it('readmits a device past its fixed date with a new pre-approved key', async () => {
      const node = await join({ preApproved: true });
      await set(node.id, "key_auto_renew = FALSE, key_expires_at = NOW() - INTERVAL '1 hour'");
      const good = await mint({ pre_approved: true });
      const back = await comeBack(node, { preauth_key: good.secret });
      assert.strictEqual(back.status, 200, JSON.stringify(back.body));
      assert.strictEqual((await beat({ ...node, credential: back.body.credential })).status, 200);
    });

    // Nodes that wait for a change instead of asking every few seconds hear of one only when this number moves.
    it('moves the version of the network with every decision that changes who is in it', async () => {
      const version = async () =>
        Number((await pool.query("SELECT epoch FROM mesh_epochs WHERE name = 'netmap'")).rows[0].epoch);
      const moves = async (what, act) => {
        const was = await version();
        await act();
        assert.ok((await version()) > was, what);
      };
      const node = await join();
      await moves('approval', () => api('post', `/nodes/${node.id}/approve`, 'admin'));
      await set(node.id, "key_expires_at = NOW() - INTERVAL '1 minute', key_auto_renew = FALSE");
      await moves('expiry', () => DeviceAdmission.sweepExpired(longUp));
      await moves('approval after expiry', () => api('post', `/nodes/${node.id}/approve`, 'admin'));
      await set(node.id, "key_expires_at = NOW() - INTERVAL '1 minute', key_auto_renew = FALSE");
      await moves('expiry found when the device registers', () => comeBack(node));
      const { secret } = await mint({ pre_approved: true });
      await moves('a new pre-approved key', () => comeBack(node, { preauth_key: secret }));
      assert.strictEqual((await row(node.id)).admission_hold, null);
    });

    it('tells the map why a device is out', async () => {
      const held = await join();
      const topo = await api('get', '/stats/topology', 'admin');
      const shown = topo.body.nodes.find((n) => n.id === held.id);
      assert.strictEqual(shown.admission_hold, 'pending_approval');
      assert.strictEqual(shown.quarantine_reason, 'admission:pending_approval');
    });
  });
});
