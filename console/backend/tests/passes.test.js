// A pass for a visitor (ADR 0090): it reaches its services and nothing else, it ends once, and nothing else changes it.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { settle } = require('./helpers/settle');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { openRanges } = require('../services/AclImpact');
const MemberRemoval = require('../services/MemberRemoval');
const NetmapService = require('../services/NetmapService');
const OwnDevices = require('../services/OwnDevices');
const Passes = require('../services/Passes');
const ServiceAccess = require('../services/ServiceAccess');
const SignedDeviceList = require('../services/SignedDeviceList');
const WholeNetwork = require('../services/WholeNetwork');

const ORG = 'org-pass';
const OTHER = 'org-pass-other';
const ADDRESS = {
  gateway: '100.64.50.1',
  nas: '100.64.50.2',
  printer: '100.64.50.3',
  laptop: '100.64.50.4',
  secret: '100.64.50.5'
};
const idOf = (name) => `node-pass-${name}`;
const key = () => crypto.randomBytes(32).toString('base64');
const PORTS = [80, 443, 445, 9100];

describe('a pass', () => {
  let db;
  let pool;
  let app;
  const as = {};

  const call = (who, method, path, body) =>
    request(app)[method](`/api${path}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const wanted = (services, more = {}) => ({
    name: 'Uncle Pino',
    public_key: key(),
    preshared_key: key(),
    service_ids: services,
    minutes: 60,
    ...more
  });
  async function made(services, more) {
    const res = await call('admin', 'post', '/passes', wanted(services, more));
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }
  async function refused(status, code, services, more, who = 'admin') {
    const res = await call(who, 'post', '/passes', wanted(services, more));
    assert.deepStrictEqual([res.status, res.body.code], [status, code], JSON.stringify(res.body));
  }
  async function service(name, node, port, more = {}) {
    const res = await call('admin', 'post', '/services', { node_id: idOf(node), name, kind: 'web', port, ...more });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.service.id;
  }
  const rule = (more) =>
    AclEngine.createRule({ priority: 5, action: 'DROP', protocol: 'ALL', ...more }, { organizationId: ORG });
  const policy = (value) => pool.query('UPDATE organizations SET default_policy = $2 WHERE id = $1', [ORG, value]);
  const nodeOf = async (id) => (await pool.query('SELECT * FROM nodes WHERE id = $1', [id])).rows[0];
  const letExpire = async (id) => {
    await pool.query("UPDATE nodes SET pass_ends_at = NOW() - INTERVAL '1 second' WHERE id = $1", [id]);
    await pool.query("UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second' WHERE node_id = $1", [id]);
  };
  /** How often the audit trail says it of this device or service. */
  const audited = async (type, id) => {
    await settleAuditWrites();
    const { rowCount } = await pool.query('SELECT 1 FROM audit_events WHERE event_type = $1 AND target_id = $2', [
      type,
      id
    ]);
    return rowCount;
  };

  /** Every pair of devices and port that is open, the same for the nodes, the simulator, the preview and the policy tests. */
  async function reaches() {
    const { rows: nodes } = await pool.query(
      'SELECT id, name, overlay_ipv4 AS ip FROM nodes WHERE organization_id = $1 ORDER BY id',
      [ORG]
    );
    const rules = await AclEngine.listRules(ORG);
    const defaultPolicy = await AclPolicyGuard.defaultPolicyOf(ORG);
    const open = AclEngine.opensByDefault(rules, defaultPolicy);
    const compiled = new Map();
    for (const n of nodes) compiled.set(n.id, await AclEngine.compilePolicyFor(n.id));
    const says = (entries, peer, port) =>
      entries.find(
        (r) =>
          r.allowed_peer_vip === peer &&
          ['ALL', 'TCP'].includes(r.protocol) &&
          r.port_ranges.some((p) => port >= p.start && port <= p.end)
      )?.action === 'ACCEPT';
    const found = [];
    for (const from of nodes) {
      for (const to of nodes.filter((n) => n !== from)) {
        for (const port of PORTS) {
          const packet = { source_ip: from.ip, destination_ip: to.ip, protocol: 'TCP', port };
          const sends = says(compiled.get(from.id).outbound_rules, to.ip, port);
          const takes = says(compiled.get(to.id).inbound_rules, from.ip, port);
          const said = await AclEngine.simulatePacket({ ...packet, organizationId: ORG, defaultPolicy });
          const [test] = await AclPolicyGuard.failingTests({
            organizationId: ORG,
            rules,
            defaultPolicy,
            tests: [{ ...packet, expect: 'ACCEPT' }]
          });
          const preview = openRanges(rules, open, from.ip, to.ip, 'TCP').some((p) => port >= p.start && port <= p.end);
          assert.deepStrictEqual(
            [takes, said.verdict === 'ACCEPT', !test, preview],
            [sends, sends, sends, sends],
            `${from.name} to ${to.name}:${port}: not everybody says the same`
          );
          if (sends) found.push(`${from.name}>${to.name}:${port}`);
        }
      }
    }
    return found.sort();
  }
  const about = (found, name) => found.filter((line) => line.includes(name));

  before(async () => {
    db = await setupTestDatabase('passes');
    ({ pool } = db);
    app = createApp();
    for (const [id, slug] of [
      [ORG, 'pass'],
      [OTHER, 'elsewhere']
    ]) {
      await pool.query(`INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, $2, $2, 'open')`, [
        id,
        slug
      ]);
    }
  });

  beforeEach(async () => {
    await settleAuditWrites();
    for (const table of ['services', 'acl_rules', 'acl_policy_tests', 'access_groups', 'nodes', 'compartments']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [[ORG, OTHER]]);
    }
    await pool.query('DELETE FROM users WHERE id LIKE $1', ['usr-pass-%']);
    for (const [name, org, role] of [
      ['admin', ORG, 'admin'],
      ['owner', ORG, 'owner'],
      ['network', ORG, 'network_admin'],
      ['auditor', ORG, 'auditor'],
      ['member', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-pass-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, 'x', 'user', $3)`,
        [id, `pass-${name}`, org]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        org,
        role
      ]);
      as[name] = await issueConsoleTestToken({
        sub: id,
        id,
        username: `pass-${name}`,
        role: 'user',
        organization_id: org
      });
    }
    await policy('open');
    for (const [name, address] of Object.entries(ADDRESS)) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy,
                            profile_gateway_endpoint, node_capabilities)
         VALUES ($1, $2, 'usr-pass-admin', $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, $7, $8)`,
        [
          idOf(name),
          ORG,
          name,
          address,
          `fd00:50::${address.split('.')[3]}`,
          crypto.randomBytes(32).toString('hex'),
          name === 'gateway' ? 'vpn.example.org:51820' : null,
          name === 'gateway' ? ['pass-end-v1', 'rule-end-v1'] : []
        ]
      );
    }
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('is made whole: a device, a grant for each service with the same end, and a profile for those hosts alone', async () => {
    const photos = await service('Photos', 'nas', 443);
    const paper = await service('Printer', 'printer', 9100, { kind: 'printer' });
    const before = Number(await AclEngine.getEpoch('netmap'));
    const answer = await made([paper, photos, photos]);

    assert.deepStrictEqual(Object.keys(answer.profile).sort(), [
      'address',
      'allowed_ips',
      'endpoint',
      'server_public_key'
    ]);
    assert.deepStrictEqual(answer.profile.allowed_ips.sort(), [`${ADDRESS.nas}/32`, `${ADDRESS.printer}/32`]);
    assert.strictEqual(answer.profile.endpoint, 'vpn.example.org:51820');
    assert.strictEqual(Buffer.from(answer.profile.server_public_key, 'base64').length, 32);
    assert.deepStrictEqual(answer.open, [
      { service_id: photos, name: 'Photos', kind: 'web', address: ADDRESS.nas, port: 443, protocol: 'TCP' },
      { service_id: paper, name: 'Printer', kind: 'printer', address: ADDRESS.printer, port: 9100, protocol: 'TCP' }
    ]);
    const { pass } = answer;
    assert.deepStrictEqual(pass.created_by, { id: 'usr-pass-admin', name: 'pass-admin' });
    assert.deepStrictEqual([pass.name, pass.online, pass.last_seen_at], ['Uncle Pino', false, null]);
    assert.deepStrictEqual(
      pass.services.map((s) => s.id),
      [photos, paper]
    );
    assert.ok(Math.abs(new Date(pass.ends_at) - Date.now() - 3600_000) < 60_000);
    assert.ok(Number(await AclEngine.getEpoch('netmap')) > before);

    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM service_grants g JOIN nodes n ON n.id = g.node_id
        WHERE n.id = $1 AND g.expires_at = n.pass_ends_at`,
      [pass.id]
    );
    assert.strictEqual(rows[0].n, 2);
    // A program from before passes finds no key here, and so gives the device to no gateway.
    assert.strictEqual((await nodeOf(pass.id)).preshared_key, null);
    const list = (await call('owner', 'get', '/passes')).body;
    assert.deepStrictEqual([list.passes, list.can_make, 'reason' in list], [[pass], true, false]);
    const { nodes } = (await call('admin', 'get', '/nodes')).body;
    assert.strictEqual(nodes.find((n) => n.id === pass.id).pass_ends_at, pass.ends_at);
    assert.strictEqual(nodes.find((n) => n.id === idOf('nas')).pass_ends_at, null);
    assert.strictEqual(await audited('PASS_CREATED', pass.id), 1);
  });

  for (const value of ['open', 'deny']) {
    it(`reaches its services and nothing else, and nothing reaches it, with the default "${value}"`, async () => {
      await policy(value);
      const photos = await service('Photos', 'nas', 443);
      await service('Files', 'nas', 445, { kind: 'files_smb', access: [{ subject: 'everyone', minutes: null }] });
      const before = await reaches();
      const { pass } = await made([photos]);
      const now = await reaches();
      assert.deepStrictEqual(about(now, 'Uncle Pino'), ['Uncle Pino>nas:443']);
      assert.deepStrictEqual(
        now.filter((line) => !line.includes('Uncle Pino')),
        before
      );
      // Two passes do not reach each other either.
      await made([photos], { name: 'Aunt Rosa' });
      assert.deepStrictEqual(about(await reaches(), 'Rosa'), ['Aunt Rosa>nas:443']);
      assert.strictEqual((await call('admin', 'delete', `/passes/${pass.id}`)).status, 204);
      assert.deepStrictEqual(about(await reaches(), 'Pino'), []);
    });
  }

  it('is not opened by a rule of an administrator, and is closed by one', async () => {
    const photos = await service('Photos', 'nas', 443);
    const { pass, profile } = await made([photos]);
    await rule({ action: 'ACCEPT', source_cidr: `${profile.address}/32`, destination_cidr: '0.0.0.0/0' });
    await rule({ action: 'ACCEPT', source_cidr: '0.0.0.0/0', destination_cidr: '0.0.0.0/0' });
    assert.deepStrictEqual(about(await reaches(), 'Pino'), ['Uncle Pino>nas:443']);
    await rule({
      priority: 900,
      source_cidr: '0.0.0.0/0',
      destination_cidr: `${ADDRESS.nas}/32`,
      port_start: 443,
      port_end: 443
    });
    assert.deepStrictEqual(about(await reaches(), 'Pino'), ['Uncle Pino>nas:443']);
    await pool.query("DELETE FROM acl_rules WHERE action = 'ACCEPT'");
    assert.deepStrictEqual(about(await reaches(), 'Pino'), []);
    const { services } = (await call('admin', 'get', '/services')).body;
    const access = services.find((s) => s.id === photos).access.find((g) => g.node_id === pass.id);
    assert.ok(access.kept_out_by_rule, 'the page of the service says that a rule keeps it out');
  });

  it('says why in the simulator without naming a rule nobody wrote, and is not in the list of rules', async () => {
    const { profile } = await made([await service('Photos', 'nas', 443)]);
    const said = await AclEngine.simulatePacket({
      source_ip: profile.address,
      destination_ip: ADDRESS.laptop,
      protocol: 'TCP',
      port: 80,
      defaultPolicy: 'open',
      organizationId: ORG
    });
    assert.deepStrictEqual([said.verdict, said.matched_rule], ['DROP', null]);
    assert.match(said.reason, /pass/);
    const rules = (await call('admin', 'get', '/acl/rules')).body;
    assert.ok(!JSON.stringify(rules).includes('"pass-'));
  });

  it('is counted as open where its service is shown, and is not part of everybody', async () => {
    const photos = await service('Photos', 'nas', 443);
    const forAll = await service('Notes', 'nas', 80, { access: [{ subject: 'everyone', minutes: null }] });
    const shown = async (id) =>
      (await call('admin', 'get', '/services')).body.services
        .find((s) => s.id === id)
        .access.map(({ devices, devices_open }) => ({ devices, devices_open }));
    const everybody = await shown(forAll);
    await made([photos]);
    assert.deepStrictEqual(await shown(photos), [{ devices: 1, devices_open: 1 }]);
    assert.deepStrictEqual(await shown(forAll), everybody);
  });

  it('reaches no home network, not even one for everybody', async () => {
    await pool.query(
      "UPDATE nodes SET lan_whole = TRUE, lan_networks = '{192.168.7.0/24}', node_capabilities = $2 WHERE id = $1",
      [idOf('nas'), [WholeNetwork.CAPABILITY]]
    );
    const res = await call('admin', 'post', '/services', {
      node_id: idOf('nas'),
      name: 'Home',
      kind: 'network',
      lan_network: '192.168.7.0/24',
      access: [{ subject: 'everyone', minutes: null }]
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    const { pass, profile } = await made([await service('Photos', 'nas', 443)]);
    const [home] = await WholeNetwork.planOf(ORG);
    assert.strictEqual(home.clients.has(idOf('laptop')), true);
    assert.strictEqual(home.clients.has(pass.id), false);
    const said = await AclEngine.simulatePacket({
      source_ip: profile.address,
      destination_ip: home.mapped.replace(/0\/24$/, '9'),
      protocol: 'TCP',
      port: 80,
      defaultPolicy: 'open',
      organizationId: ORG
    });
    assert.deepStrictEqual([said.verdict, said.matched_rule], ['DROP', null], said.reason);
    assert.match(said.reason, /may not use Home/);
    await refused(400, 'not_for_a_pass', [res.body.service.id]);
  });

  it('is no rule of an administrator: an open network with a pass is still shown as open', async () => {
    await made([await service('Photos', 'nas', 443)]);
    await policy('open');
    assert.strictEqual((await call('admin', 'get', '/acl/rules')).body.policy_is_open, true);
  });

  it('is refused for a screen, for a service that is not there and for a hidden one', async () => {
    await refused(400, 'not_for_a_pass', [await service('Screen', 'laptop', 7610, { kind: 'desktop' })]);
    // Nor does a service that a pass has already become one.
    const remote = await service('Remote', 'nas', 3389, { kind: 'desktop' });
    const move = () => call('admin', 'put', `/services/${remote}`, { port: 7610 });
    const { pass } = await made([remote]);
    const answer = await move();
    assert.deepStrictEqual([answer.status, answer.body.code], [400, 'not_for_a_pass']);
    assert.strictEqual((await call('admin', 'delete', `/passes/${pass.id}`)).status, 204);
    assert.strictEqual((await move()).status, 200);
    await refused(404, 'no_such_service', ['svc-none']);
    const hidden = await service('Safe', 'secret', 443);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-pass-hidden', $1, 'H', 'h', TRUE)`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-pass-hidden' WHERE id = $1", [idOf('secret')]);
    await refused(404, 'no_such_service', [hidden]);
    assert.strictEqual((await call('admin', 'get', '/passes')).body.passes.length, 0);
  });

  it('is not changed like another device', async () => {
    const photos = await service('Photos', 'nas', 443);
    const notes = await service('Notes', 'nas', 80);
    const { pass } = await made([photos]);
    const { body: group } = await call('admin', 'post', '/groups', { name: 'Family', members: [] });
    const groupId = (group.group || group).id;
    await pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-pass-line', $1, 'L', 'l'), ('cmp-' || $1, $1, 'D', 'default')",
      [ORG]
    );
    for (const [method, path, body] of [
      ['put', `/devices/${pass.id}/exit`, { exit_node_id: idOf('laptop') }],
      ['put', `/devices/${pass.id}/gateway`, { gateway_node_id: idOf('gateway') }],
      ['put', `/devices/${pass.id}/only-me`, { only_me: true }],
      ['put', `/devices/${pass.id}/own`, { totp_code: '123456' }],
      ['put', `/nodes/${pass.id}/person`, { user_id: 'usr-pass-member' }],
      ['put', `/nodes/${pass.id}/key-expiry`, { days: 30 }],
      ['put', `/nodes/${pass.id}/router-port`, { enabled: true }],
      ['put', `/nodes/${pass.id}`, { role: 'EXIT_BRIDGE' }],
      ['post', `/nodes/${pass.id}/approve`, {}],
      ['post', `/nodes/${pass.id}/rotate-key`, {}],
      ['post', `/nodes/${pass.id}/action`, { action: 'set_exit' }],
      ['put', `/connection-order/devices/${pass.id}`, { order: ['wireguard'] }],
      ['post', `/services/${notes}/access`, { subject: 'device', id: pass.id, minutes: null }],
      ['post', '/services', { node_id: pass.id, name: 'Mine', kind: 'web', port: 80 }],
      ['post', `/groups/${groupId}/members`, { members: [{ node_id: pass.id }] }],
      ['post', '/compartments/cmp-pass-line/members', { node_ids: [pass.id] }],
      ['post', `/compartments/cmp-${ORG}/split`, { name: 'Part', node_ids: [pass.id] }]
    ]) {
      const res = await call('owner', method, path, body);
      assert.deepStrictEqual(
        // The groups of devices say their code as the error.
        [res.status, res.body.code || res.body.error],
        [409, 'is_a_pass'],
        `${method} ${path}: ${JSON.stringify(res.body)}`
      );
    }
    const as_it_was = await nodeOf(pass.id);
    assert.deepStrictEqual(about(await reaches(), 'Pino'), ['Uncle Pino>nas:443']);
    assert.strictEqual((await call('admin', 'put', `/nodes/${pass.id}`, { name: 'Pino' })).status, 200);
    assert.strictEqual((await nodeOf(pass.id)).pass_ends_at.getTime(), as_it_was.pass_ends_at.getTime());
    // What another organization asks about is not there, whatever it is.
    assert.strictEqual((await call('stranger', 'put', `/nodes/${pass.id}/person`, {})).status, 404);
    assert.notStrictEqual(
      (await call('stranger', 'put', `/devices/${pass.id}/exit`, { exit_node_id: null })).status,
      409
    );
  });

  it('ends at its time, once, with two servers side by side', async () => {
    const photos = await service('Photos', 'nas', 443);
    const { pass } = await made([photos]);
    const stays = (await made([photos], { name: 'Aunt Rosa' })).pass;
    const { public_key } = await nodeOf(pass.id);
    assert.strictEqual(await Passes.endExpired(), 0);
    await letExpire(pass.id);
    const before = Number(await AclEngine.getEpoch('netmap'));
    const ended = await Promise.all([Passes.endExpired(), Passes.endExpired(), Passes.endExpired()]);
    assert.deepStrictEqual(ended.sort(), [0, 0, 1]);
    assert.strictEqual(await nodeOf(pass.id), undefined);
    assert.ok(await nodeOf(stays.id));
    assert.ok(Number(await AclEngine.getEpoch('netmap')) > before);
    const { rowCount } = await pool.query('SELECT 1 FROM revoked_keys WHERE public_key_hex = $1', [
      Buffer.from(public_key, 'base64').toString('hex')
    ]);
    assert.strictEqual(rowCount, 1);
    assert.strictEqual(await audited('PASS_ENDED', pass.id), 1);
    assert.strictEqual(await audited('SERVICE_ACCESS_ENDED', photos), 0);
  });

  it('reaches nothing when its grants go before it', async () => {
    await policy('open');
    const photos = await service('Photos', 'nas', 443);
    const { pass } = await made([photos]);
    await letExpire(pass.id);
    assert.strictEqual(await ServiceAccess.endExpired(), 1);
    assert.ok(await nodeOf(pass.id));
    assert.deepStrictEqual(about(await reaches(), 'Pino'), []);
    assert.strictEqual(await audited('SERVICE_ACCESS_ENDED', photos), 0);
  });

  it('is given another end with its grants, but not once its time is over', async () => {
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    const res = await call('admin', 'put', `/passes/${pass.id}/end`, { minutes: 1440 });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.ok(Math.abs(new Date(res.body.pass.ends_at) - Date.now() - 86_400_000) < 60_000);
    const { rows } = await pool.query(
      'SELECT g.expires_at = n.pass_ends_at AS same FROM service_grants g JOIN nodes n ON n.id = g.node_id WHERE n.id = $1',
      [pass.id]
    );
    assert.deepStrictEqual(rows, [{ same: true }]);
    assert.strictEqual(await audited('PASS_END_CHANGED', pass.id), 1);
    await letExpire(pass.id);
    assert.strictEqual((await call('admin', 'put', `/passes/${pass.id}/end`, { minutes: 1440 })).status, 404);
    assert.strictEqual((await call('admin', 'put', `/passes/${idOf('nas')}/end`, { minutes: 1440 })).status, 404);
    assert.strictEqual((await call('admin', 'delete', `/passes/${idOf('nas')}`)).status, 404);
    assert.ok(await nodeOf(idOf('nas')));
  });

  it('is taken back at once', async () => {
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    assert.strictEqual((await call('stranger', 'delete', `/passes/${pass.id}`)).status, 404);
    assert.strictEqual((await call('owner', 'delete', `/passes/${pass.id}`)).status, 204);
    assert.strictEqual(await nodeOf(pass.id), undefined);
    assert.strictEqual(await audited('PASS_TAKEN_BACK', pass.id), 1);
  });

  it('goes with whoever made it, and its block does not stop them from adding a device', async () => {
    const photos = await service('Photos', 'nas', 443);
    const { pass } = await made([photos]);
    const second = (await made([photos], { name: 'Aunt Rosa' })).pass;
    assert.strictEqual((await call('owner', 'post', `/nodes/${pass.id}/quarantine`, { reason: 'x' })).status, 200);
    await pool.query("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-pass-admin'");
    const added = await call('admin', 'post', '/devices/profile', {
      name: 'phone',
      public_key: key(),
      preshared_key: key()
    });
    assert.strictEqual(added.status, 201, JSON.stringify(added.body));
    const { held } = await MemberRemoval.removeMember(ORG, 'usr-pass-admin', { id: 'usr-pass-owner', role: 'user' });
    assert.deepStrictEqual([held.includes(added.body.device_id), held.includes(second.id)], [true, false]);
    assert.strictEqual((await nodeOf(second.id)).is_quarantined, true, 'shut out before the sweep comes by');
    assert.strictEqual(await Passes.endExpired(), 2);
    assert.strictEqual(await nodeOf(pass.id), undefined);
    assert.strictEqual((await nodeOf(added.body.device_id)).admission_hold, 'pending_approval');
    assert.strictEqual(await audited('PASS_TAKEN_BACK', pass.id), 1);
  });

  it('is for owners and administrators of the organization, as they are at that moment', async () => {
    const photos = await service('Photos', 'nas', 443);
    for (const who of ['network', 'auditor', 'member']) {
      await refused(403, 'administrators_only', [photos], {}, who);
      assert.strictEqual((await call(who, 'get', '/passes')).status, 403);
    }
    await refused(409, 'no_profile_gateway', [photos], {}, 'stranger');
    await pool.query(
      `UPDATE nodes SET profile_gateway_endpoint = 'vpn.example.org:51820', organization_id = $2,
              node_capabilities = '{pass-end-v1}' WHERE id = $1`,
      [idOf('secret'), OTHER]
    );
    await refused(404, 'no_such_service', [photos], {}, 'stranger');
    assert.deepStrictEqual((await call('stranger', 'get', '/passes')).body.passes, []);
    // Read again in the transaction: a role that was taken away meanwhile counts for nothing.
    const actor = {
      user: { id: 'usr-pass-member', organization_id: ORG },
      organizationIdAtIssue: ORG,
      seesHidden: false
    };
    const asked = { name: 'x', publicKey: key(), presharedKey: key(), serviceIds: [photos], minutes: 60 };
    await assert.rejects(Passes.create(ORG, asked, actor), { code: 'administrators_only' });
  });

  it('is refused with fields that are not right', async () => {
    const photos = await service('Photos', 'nas', 443);
    for (const minutes of [14, 43201, 60.5, '60', null, undefined]) {
      await refused(400, 'invalid_minutes', [photos], { minutes });
    }
    await refused(400, 'invalid_name', [photos], { name: ' ' });
    await refused(400, 'invalid_key', [photos], { public_key: 'x' });
    await refused(400, 'invalid_key', [photos], { preshared_key: undefined });
    for (const ids of [[], undefined, [1], 'svc', Array(21).fill(photos)]) await refused(400, 'invalid_request', ids);
    const { rows } = await pool.query('SELECT 1 FROM nodes WHERE pass_ends_at IS NOT NULL');
    assert.strictEqual(rows.length, 0);
    const public_key = key();
    await made([photos], { public_key });
    await refused(409, 'public_key_in_use', [photos], { public_key });
  });

  it('is refused for the twenty-first, also when they are asked for at the same moment', async () => {
    const photos = await service('Photos', 'nas', 443);
    for (let i = 0; i < 18; i++) await made([photos], { name: `v${i}` });
    const answers = await Promise.all(
      Array.from({ length: 4 }, () => call('admin', 'post', '/passes', wanted([photos])))
    );
    assert.deepStrictEqual(answers.map((r) => r.body.code || r.status).sort(), [
      201,
      201,
      'too_many_passes',
      'too_many_passes'
    ]);
  });

  it('is judged by the policy tests, and nothing is left of one that breaks them', async () => {
    const photos = await service('Photos', 'nas', 443);
    // Addresses are given out one after the other.
    const next = (await made([photos])).profile.address.replace(/\d+$/, (last) => Number(last) + 1);
    await pool.query('DELETE FROM nodes WHERE pass_ends_at IS NOT NULL');
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect, description)
       VALUES ('apt-pass', $1, $2, $3, 'TCP', 443, 'DROP', 'nobody')`,
      [ORG, next, ADDRESS.nas]
    );
    const res = await call('admin', 'post', '/passes', wanted([photos]));
    assert.deepStrictEqual([res.status, res.body.error], [409, 'policy_tests_failed'], JSON.stringify(res.body));
    assert.strictEqual((await call('admin', 'get', '/passes')).body.passes.length, 0);
  });

  it('cannot be made without a gateway, nor where the devices are on a signed list', async () => {
    const photos = await service('Photos', 'nas', 443);
    await pool.query('UPDATE nodes SET profile_gateway_endpoint = NULL');
    const state = async () => {
      const { can_make, reason } = (await call('admin', 'get', '/passes')).body;
      return [can_make, reason];
    };
    assert.deepStrictEqual(await state(), [false, 'no_gateway']);
    await refused(409, 'no_profile_gateway', [photos]);
    await pool.query(
      "UPDATE nodes SET profile_gateway_endpoint = 'vpn.example.org:51820', node_capabilities = $2 WHERE id = $1",
      [idOf('gateway'), ['signed-membership-v1']]
    );
    assert.deepStrictEqual(await state(), [false, 'signed_list']);
    await refused(409, 'signed_list', [photos]);
  });

  const gatewayMap = async (id = idOf('gateway')) => NetmapService.buildNetmap(id);
  const entryOf = async (pass, gateway) => (await gatewayMap(gateway)).peers.find((p) => p.node_id === pass.id);
  const knows = (name, ...capabilities) =>
    pool.query('UPDATE nodes SET node_capabilities = $2 WHERE id = $1', [idOf(name), capabilities]);

  it('is told with its end to its gateway, and with the end of its services to whoever knows it', async () => {
    await policy('deny');
    const { pass, profile } = await made([await service('Photos', 'nas', 443)]);
    await pool.query("UPDATE nodes SET pass_ends_at = '2031-05-06 07:08:09.987+00' WHERE id = $1", [pass.id]);
    await pool.query("UPDATE service_grants SET expires_at = '2031-05-06 07:08:09.987+00'");
    const END = '2031-05-06T07:08:09Z';
    const entry = await entryOf(pass);
    assert.strictEqual(entry.ends_at, END);
    const accepts = (rules) => rules.filter((r) => r.action === 'ACCEPT').map((r) => [r.allowed_peer_vip, r.until]);
    assert.deepStrictEqual(accepts(entry.acl.outbound_rules), [[ADDRESS.nas, END]]);
    assert.strictEqual(JSON.stringify(await gatewayMap()), JSON.stringify(await gatewayMap()));
    const nas = async () => (await NetmapService.buildNetmap(idOf('nas'))).acl.inbound_rules;
    const ofPass = async () => accepts((await nas()).filter((r) => r.allowed_peer_vip === profile.address));
    assert.deepStrictEqual(await ofPass(), [[profile.address, undefined]], 'an older node would refuse the map');
    await knows('nas', 'rule-end-v1');
    assert.deepStrictEqual(await ofPass(), [[profile.address, END]]);
  });

  it('is not made at a gateway that would not end it, and does not live on at one', async () => {
    const photos = await service('Photos', 'nas', 443);
    const { pass } = await made([photos]);
    await knows('gateway', 'rule-end-v1');
    const { can_make, reason } = (await call('admin', 'get', '/passes')).body;
    assert.deepStrictEqual([can_make, reason], [false, 'gateway_too_old']);
    await refused(409, 'gateway_too_old', [photos]);
    assert.strictEqual(await entryOf(pass), undefined, 'the gateway went back to an old program');
    await knows('gateway', 'pass-end-v1');
    assert.ok(await entryOf(pass));

    // Another default: the pass stays with its gateway. That one is none any more: the new one serves it if it can end it.
    await pool.query(
      `UPDATE nodes SET profile_gateway_endpoint = 'b.example.org:51820', is_default_profile_gateway = TRUE WHERE id = $1`,
      [idOf('laptop')]
    );
    await refused(409, 'gateway_too_old', [photos]);
    await made([photos], { name: 'Aunt Rosa', gateway_node_id: idOf('gateway') });
    assert.ok(await entryOf(pass));
    assert.strictEqual(await entryOf(pass, idOf('laptop')), undefined);
    await pool.query('UPDATE nodes SET profile_gateway_endpoint = NULL WHERE id = $1', [idOf('gateway')]);
    assert.strictEqual(await entryOf(pass, idOf('laptop')), undefined, 'no pass without its end');
    await knows('laptop', 'pass-end-v1');
    assert.ok((await entryOf(pass, idOf('laptop'))).ends_at);
  });

  it('goes when its maker does not run the organization any more, whoever decided that', async () => {
    const photos = await service('Photos', 'nas', 443);
    const goes = async (what) => {
      const { pass } = await made([photos]);
      assert.strictEqual(await Passes.endExpired(), 0);
      await pool.query(what);
      assert.strictEqual(await Passes.endExpired(), 1, what);
      assert.deepStrictEqual([await nodeOf(pass.id), await audited('PASS_TAKEN_BACK', pass.id)], [undefined, 1]);
      await pool.query(
        "UPDATE users SET status = 'active', oidc_idp_id = NULL, oidc_sub = NULL, provider_refused_at = NULL WHERE id = 'usr-pass-admin'"
      );
      await pool.query("UPDATE memberships SET role = 'admin' WHERE user_id = 'usr-pass-admin'");
    };
    await goes("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-pass-admin'");
    await goes("UPDATE users SET status = 'suspended' WHERE id = 'usr-pass-admin'");
    await pool.query(
      `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, strict,
         signing_keys, redirect_uri)
       VALUES ('oidc-pass', $1, 'https://id.example.org', 'x', 'x', TRUE, '[]', 'https://nn.example.org/oidc/callback')`,
      [ORG]
    );
    // The shared sign-in says no (migration 146).
    await goes(
      "UPDATE users SET oidc_idp_id = 'oidc-pass', oidc_sub = 'maker', provider_refused_at = NOW() WHERE id = 'usr-pass-admin'"
    );
  });

  it('is not made for a service that a rule or another subnet closes to it, and says which', async () => {
    const photos = await service('Photos', 'nas', 443);
    const paper = await service('Printer', 'printer', 9100, { kind: 'printer' });
    const closed = async (services) => {
      const res = await call('admin', 'post', '/passes', wanted(services));
      const { rowCount } = await pool.query('SELECT 1 FROM nodes WHERE pass_ends_at IS NOT NULL');
      return [res.status, res.body.code, res.body.service?.name, rowCount];
    };
    await rule({ source_cidr: '100.64.0.0/10', destination_cidr: `${ADDRESS.nas}/32`, port_start: 443, port_end: 443 });
    assert.deepStrictEqual(await closed([paper, photos]), [409, 'service_closed', 'Photos', 0]);
    await pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-pass-far', $1, 'F', 'f')",
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-pass-far' WHERE id = $1", [idOf('printer')]);
    assert.deepStrictEqual(await closed([paper]), [409, 'service_closed', 'Printer', 0]);
    await pool.query("DELETE FROM acl_rules WHERE action = 'DROP'");
    await made([photos]);
  });

  it('rings when it tries a decoy on the host of its service', async () => {
    const { pass, profile } = await made([await service('Photos', 'nas', 443)]);
    await pool.query(
      "INSERT INTO decoys (id, organization_id, node_id, kind, port, state) VALUES ('dcy-pass', $1, $2, 'files', 445, 'active'), ('dcy-pass-2', $1, $3, 'files', 445, 'active')",
      [ORG, idOf('nas'), idOf('laptop')]
    );
    const tries = async () =>
      (await entryOf(pass)).acl.outbound_rules
        .filter((r) => r.action === 'ACCEPT' && r.port_ranges[0].start === 445)
        .map((r) => r.allowed_peer_vip);
    assert.deepStrictEqual(await tries(), [ADDRESS.nas], 'its try leaves the gateway, to that host alone');
    const { inbound_rules } = await AclEngine.compilePolicyFor(idOf('nas'));
    const first = inbound_rules.find((r) => r.allowed_peer_vip === profile.address && r.port_ranges[0].start !== 443);
    assert.strictEqual(first.action, 'DROP', 'and nobody is let in there');
    await rule({ source_cidr: `${profile.address}/32`, destination_cidr: `${ADDRESS.nas}/32`, port_start: 445 });
    assert.deepStrictEqual(await tries(), []);
  });

  it('is judged the same in the preview of a rule that is not saved', async () => {
    await policy('deny');
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    const everybody = { action: 'ACCEPT', source_cidr: '0.0.0.0/0', destination_cidr: '0.0.0.0/0', priority: 1 };
    const accepts = async (node, side, candidate) =>
      (await AclEngine.compilePreview(node, candidate))[side].filter((r) => r.action === 'ACCEPT');
    const [before, after] = [
      await accepts(pass.id, 'outbound_rules', null),
      await accepts(pass.id, 'outbound_rules', everybody)
    ].map((rules) => rules.map((r) => [r.allowed_peer_vip, r.port_ranges]));
    assert.deepStrictEqual(before, [[ADDRESS.nas, [{ start: 443, end: 443 }]]]);
    // The saved rule comes after what closes the pass, which decides.
    const first = (await AclEngine.compilePreview(pass.id, everybody)).outbound_rules.find(
      (r) => r.allowed_peer_vip === ADDRESS.laptop
    );
    assert.deepStrictEqual([after[0], first.action], [before[0], 'DROP']);
    assert.ok(!JSON.stringify(await AclEngine.compilePreview(pass.id, everybody)).includes('until'));
  });

  it('gets nowhere but to its services, with an exit, own devices and a rule for everything', async () => {
    const { rows: groups } = await pool.query(
      "INSERT INTO access_groups (id, organization_id, name) VALUES ('grp-pass', $1, 'All') RETURNING id",
      [ORG]
    );
    // A phone that leaves through the laptop: the gateway holds a way to the internet.
    await pool.query("UPDATE nodes SET role = 'EXIT_BRIDGE' WHERE id = $1", [idOf('laptop')]);
    const keys = { public_key: key(), preshared_key: key() };
    const phone = (await call('owner', 'post', '/devices/profile', { name: 'phone', ...keys })).body.device_id;
    const exit = await call('owner', 'put', `/devices/${phone}/exit`, { exit_node_id: idOf('laptop') });
    assert.strictEqual(exit.status, 200, JSON.stringify(exit.body));
    const own = [idOf('nas'), idOf('printer')];
    await pool.query("UPDATE nodes SET person_user_id = 'usr-pass-admin' WHERE id = ANY($1)", [own]);
    await OwnDevices.set(ORG, { mode: 'admin', devices: own }, { seesHidden: true });
    await pool.query(
      "INSERT INTO access_group_members (id, group_id, user_id) VALUES ('mem-grp-pass', 'grp-pass', 'usr-pass-admin')"
    );
    await rule({ action: 'ACCEPT', source_group_id: groups[0].id, destination_cidr: '0.0.0.0/0' });
    await rule({ action: 'ACCEPT', source_cidr: '0.0.0.0/0', destination_cidr: '0.0.0.0/0' });
    const { pass, profile } = await made([await service('Photos', 'nas', 443)]);
    assert.ok((await AclEngine.listRules(ORG)).some((r) => r.own));
    assert.deepStrictEqual(profile.allowed_ips, [`${ADDRESS.nas}/32`]);
    assert.deepStrictEqual(about(await reaches(), 'Pino'), ['Uncle Pino>nas:443']);
    const map = await gatewayMap();
    const entry = map.peers.find((p) => p.node_id === pass.id);
    assert.deepStrictEqual([entry.exit, entry.lan_access], [undefined, undefined]);
    assert.ok(map.peers.find((p) => p.node_id === phone).exit);
    const { exit_clients: clients } = await gatewayMap(idOf('laptop'));
    assert.deepStrictEqual(
      clients.map((c) => c.node_id),
      [phone]
    );
    const said = await AclEngine.simulatePacket({
      source_ip: profile.address,
      destination_ip: '198.51.100.7',
      protocol: 'TCP',
      port: 443,
      defaultPolicy: 'open',
      organizationId: ORG
    });
    assert.strictEqual(said.verdict, 'DROP');
    await pool.query("UPDATE organizations SET own_devices = 'off' WHERE id = $1", [ORG]);
  });

  it('stays off the signed list, and ends when the devices are put on one', async () => {
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    const { devices } = await SignedDeviceList.exportFor(ORG);
    assert.deepStrictEqual([devices.length, devices.some((d) => d.node_id === pass.id)], [5, false]);
    const payload = Buffer.from(JSON.stringify({ organization: ORG, serial: 1, devices })).toString('base64');
    const bundle = JSON.stringify({ context: 'neronet/membership/v1', payload, signatures: [{}] });
    await SignedDeviceList.put(ORG, bundle, { id: 'usr-pass-owner', username: 'pass-owner' });
    assert.strictEqual(await Passes.endExpired(), 1);
    assert.strictEqual(await nodeOf(pass.id), undefined);
    await pool.query('DELETE FROM organization_device_lists');
  });

  it('does not come back with a backup', async (t) => {
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    if (settle() === null) return t.skip('no psql here');
    assert.strictEqual(await Passes.endExpired(), 0, 'a server that was only off keeps its passes');
    settle('--restored');
    assert.strictEqual(await Passes.endExpired(), 1);
    assert.strictEqual(await nodeOf(pass.id), undefined);
  });

  it('is never more than a device with a plain profile, whoever writes the row', async () => {
    const { pass } = await made([await service('Photos', 'nas', 443)]);
    for (const change of [
      "person_user_id = 'usr-pass-admin'",
      `exit_node_id = '${idOf('laptop')}'`,
      "access_method = 'amneziawg'",
      "role = 'EXIT_BRIDGE'",
      "profile_gateway_endpoint = 'a.example:1'",
      "preshared_key = 'x'"
    ]) {
      await assert.rejects(pool.query(`UPDATE nodes SET ${change} WHERE id = $1`, [pass.id]), {
        constraint: 'nodes_pass_check'
      });
    }
    const file = require('path').join(__dirname, '../db/migrations/149_a_pass.sql');
    await pool.query(require('fs').readFileSync(file, 'utf8'));
    assert.ok(await nodeOf(pass.id));
  });
});
