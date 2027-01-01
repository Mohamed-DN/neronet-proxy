// Links (ADR 0092): whoever has one opens one page, the entrance reaches nothing else, and every link ends.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const dns = require('dns').promises;
const bcrypt = require('bcryptjs');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { settle } = require('./helpers/settle');
const { validateResponse } = require('../middleware/contractValidator');
const config = require('../config/env');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const AlertService = require('../services/AlertService');
const DoorCertificates = require('../services/DoorCertificates');
const { openRanges } = require('../services/AclImpact');
const Links = require('../services/Links');
const NetmapService = require('../services/NetmapService');
const NodeCredentialService = require('../services/NodeCredentialService');
const ServiceAccess = require('../services/ServiceAccess');
const WholeNetwork = require('../services/WholeNetwork');

const ORG = 'org-link';
const OTHER = 'org-link-other';
const PASSWORD = 'a password of the administrator';
const ADDRESS = {
  door: '100.64.60.1',
  entrance: '100.64.60.2',
  laptop: '100.64.60.3',
  rented: '100.64.60.4',
  phone: '100.64.60.5'
};
const SEEN_AT = { door: '203.0.113.1', entrance: '198.51.100.2', rented: '198.51.100.4' };
const PORTS = [22, 80, 443, 2342, 2343];
const CAPABILITIES = {
  door: ['https-door-v1', 'door-links-v1', 'service-names-v1', 'service-address-v1', 'lan-share-v1', 'lan-network-v1'],
  entrance: ['web-entrance-v1', 'service-names-v1', 'service-address-v1'],
  rented: ['web-entrance-v1', 'service-names-v1', 'service-address-v1'],
  laptop: ['service-names-v1', 'service-address-v1']
};
const ENDING = 'casa.example.com';
const ACCOUNT = 'https://authority.example/acct/7';
const OURS = `authority.example; validationmethods=dns-01; accounturi=${ACCOUNT}`;
const idOf = (name) => `node-link-${name}`;
const secret = () => crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');

describe('a link', () => {
  let db;
  let pool;
  let app;
  let hash;
  let caa;
  let cname;
  const as = {};
  const real = { Resolver: dns.Resolver, url: config.CONTROL_PLANE_URL, endpoint: config.SERVER_ENDPOINT };

  const call = (who, method, url, body) =>
    request(app)[method](`/api${url}`).set('Authorization', `Bearer ${as[who]}`).send(body);
  const code = (res) => [res.status, res.body.code];
  const choose = (name, who = 'admin', password = PASSWORD) =>
    call(who, 'put', '/links/entrance', { node_id: name && idOf(name), password });
  const ask = (service_id, more = {}, who = 'admin') =>
    call(who, 'post', '/links', { service_id, secret_sha256: secret(), minutes: 60, password: PASSWORD, ...more });
  async function made(service, more) {
    const res = await ask(service, more);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body;
  }
  async function service(name, port, more = {}) {
    const res = await call('admin', 'post', '/services', {
      node_id: idOf('door'),
      name,
      kind: 'web',
      port,
      page: true,
      ...more
    });
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.service.id;
  }
  const list = async (who = 'admin') => (await call(who, 'get', '/links')).body;
  const mapOf = (name) => NetmapService.buildNetmap(idOf(name));
  const selfOf = async (name) => {
    const { entrance_pages: pages, door_entrances: from, door_links: links } = (await mapOf(name)).self;
    return { pages, from, links };
  };
  const version = async () => Number(await AclEngine.getEpoch('netmap'));
  const change = (table, set, name) =>
    pool.query(`UPDATE ${table} SET ${set} WHERE ${name ? 'id' : 'organization_id'} = $1`, [name ? idOf(name) : ORG]);
  const org = (set) => pool.query(`UPDATE organizations SET ${set} WHERE id = $1`, [ORG]);
  const running = async () => (await pool.query('SELECT 1 FROM service_links WHERE ends_at > NOW()')).rowCount;
  const audited = async (type) => {
    await settleAuditWrites();
    return (await pool.query('SELECT * FROM audit_events WHERE event_type = $1 AND organization_id = $2', [type, ORG]))
      .rows;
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
    db = await setupTestDatabase('links');
    ({ pool } = db);
    app = createApp();
    hash = await bcrypt.hash(PASSWORD, 4);
  });

  beforeEach(async () => {
    await settleAuditWrites();
    for (const table of ['services', 'acl_rules', 'acl_policy_tests', 'nodes', 'compartments', 'connect_keys']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [[ORG, OTHER]]);
    }
    await pool.query('DELETE FROM users WHERE id LIKE $1', ['usr-link-%']);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [[ORG, OTHER]]);
    for (const [id, slug] of [
      [ORG, 'link'],
      [OTHER, 'elsewhere']
    ]) {
      await pool.query(
        `INSERT INTO organizations (id, name, slug, default_policy, search_domain) VALUES ($1, $2, $2, 'open', $3)`,
        [id, slug, id === ORG ? ENDING : null]
      );
    }
    for (const [name, at, role] of [
      ['admin', ORG, 'admin'],
      ['owner', ORG, 'owner'],
      ['network', ORG, 'network_admin'],
      ['auditor', ORG, 'auditor'],
      ['member', ORG, 'member'],
      ['stranger', OTHER, 'admin']
    ]) {
      const id = `usr-link-${name}`;
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $2, $1, $4, 'user', $3)`,
        [id, `link-${name}`, at, hash]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        at,
        role
      ]);
      as[name] = await issueConsoleTestToken({
        sub: id,
        id,
        username: `link-${name}`,
        role: 'user',
        organization_id: at
      });
    }
    for (const [name, address] of Object.entries(ADDRESS)) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, user_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy,
                            node_capabilities, endpoints, lan_networks)
         VALUES ($1, $2, 'usr-link-owner', $3, $4, $5, $6, 'CLIENT_ORIGIN', TRUE, $7, $8, '{192.168.7.0/24}')`,
        [
          idOf(name),
          ORG,
          name,
          address,
          `fd00:60::${address.split('.')[3]}`,
          crypto.randomBytes(32).toString('hex'),
          CAPABILITIES[name] || [],
          JSON.stringify(
            SEEN_AT[name]
              ? [
                  { ip_address: '192.168.7.9', port: 51820, protocol: 'udp', is_stun_discovered: false },
                  { ip_address: SEEN_AT[name], port: 51820, protocol: 'udp', is_stun_discovered: true }
                ]
              : []
          )
        ]
      );
    }
    await org(`door_node_id = '${idOf('door')}'`);
    await pool.query(
      `INSERT INTO door_certificates (organization_id, directory, account_url, account_key, authority, proof_domain, proof_token,
                                      name, chain, not_before, not_after, only_ours_for, caa_read_at)
       VALUES ($1, 'https://authority.example/directory', $2, 'x', 'authority.example', 'proof.example', 'x', $3, 'chain',
               NOW(), NOW() + INTERVAL '90 days', $3, NOW())`,
      [ORG, ACCOUNT, `*.${ENDING}`]
    );
    caa = [{ critical: 0, issue: OURS }];
    cname = ['_acme-challenge.proof.example.'];
    dns.Resolver = class {
      setServers() {}
      async resolveNs() {
        throw Object.assign(new Error('none'), { code: 'ENODATA' });
      }
      async resolveCname() {
        if (cname instanceof Error) throw cname;
        return cname;
      }
      async resolveCaa() {
        if (caa instanceof Error) throw caa;
        return caa;
      }
    };
  });

  afterEach(() => {
    dns.Resolver = real.Resolver;
    config.CONTROL_PLANE_URL = real.url;
    config.SERVER_ENDPOINT = real.endpoint;
  });

  after(async () => {
    await settleAuditWrites();
    await db.cleanup();
  });

  it('is made with a password, told to the two nodes, and never shows its hash again', async () => {
    const photos = await service('Photos', 2342);
    assert.deepStrictEqual([(await list()).reason, (await list()).entrance], ['no_entrance', null]);
    assert.deepStrictEqual((await list()).can_be_entrance, [
      { node_id: idOf('entrance'), name: 'entrance' },
      { node_id: idOf('rented'), name: 'rented' }
    ]);
    const chosen = await choose('entrance');
    assert.strictEqual(chosen.status, 200, JSON.stringify(chosen.body));
    assert.deepStrictEqual([chosen.body.can_make, 'reason' in chosen.body], [true, false]);
    assert.deepStrictEqual(chosen.body.entrance, {
      node_id: idOf('entrance'),
      name: 'entrance',
      online: false,
      same_as_door: false,
      unfit: null,
      same_as_console: null
    });
    // Whoever comes from there is no ordinary visitor, also while there is no link.
    const from = [ADDRESS.entrance, 'fd00:60::2'];
    assert.deepStrictEqual(await selfOf('door'), { pages: undefined, from, links: undefined });
    assert.deepStrictEqual(await selfOf('entrance'), { pages: undefined, from: undefined, links: undefined });

    const before = await version();
    const secret_sha256 = secret();
    const { link, dns: record } = await made(photos, { secret_sha256 });
    assert.ok((await version()) > before);
    assert.deepStrictEqual(record, { name: `photos.${ENDING}`, type: 'A', value: SEEN_AT.entrance });
    assert.deepStrictEqual(
      [link.service, link.name, link.created_by, link.last_used_at, link.open, link.managing],
      [
        { id: photos, name: 'Photos' },
        `photos.${ENDING}`,
        { id: 'usr-link-admin', name: 'link-admin' },
        null,
        true,
        'unknown'
      ]
    );
    assert.ok(Math.abs(new Date(link.ends_at) - Date.now() - 3600_000) < 60_000);
    assert.deepStrictEqual((await list('owner')).links, [link]);

    const { rows } = await pool.query('SELECT HOST(mesh_address) AS at FROM services WHERE id = $1', [photos]);
    assert.deepStrictEqual((await selfOf('entrance')).pages, [
      { name: `photos.${ENDING}`, address: rows[0].at, port: 443 }
    ]);
    const ends_at = `${new Date(link.ends_at).toISOString().slice(0, 19)}Z`;
    assert.deepStrictEqual(await selfOf('door'), {
      pages: undefined,
      from,
      links: [{ id: link.id, service_id: photos, name: `photos.${ENDING}`, secret_sha256, ends_at }]
    });
    assert.deepStrictEqual(await selfOf('laptop'), { pages: undefined, from: undefined, links: undefined });
    // What the nodes need beside it: each other, who sits at the address, and the page.
    const [door, entrance] = [await mapOf('door'), await mapOf('entrance')];
    assert.deepStrictEqual(
      entrance.peers.map((p) => p.node_id),
      [idOf('door')]
    );
    assert.ok(door.identities.some((i) => i.node_id === idOf('entrance') && i.addresses[0] === ADDRESS.entrance));
    assert.deepStrictEqual(
      entrance.dns.services.map((s) => [s.name, s.at, s.at_port]),
      [[`photos.${ENDING}`, rows[0].at, 443]]
    );
    for (const map of [door, entrance]) {
      const said = validateResponse('NetmapResponse', { ...map, generated_at_unix: 1 });
      assert.ok(said.valid ?? said, JSON.stringify(said));
    }

    const [entry] = await audited('LINK_CREATED');
    assert.deepStrictEqual([entry.target_id, entry.actor_user_id], [photos, 'usr-link-admin']);
    const trail = JSON.stringify((await pool.query('SELECT * FROM audit_events')).rows);
    for (const text of [trail, JSON.stringify(await list()), JSON.stringify(link)]) {
      assert.ok(!text.includes(secret_sha256));
      assert.ok(!text.includes(PASSWORD));
    }
  });

  it('gives the same bytes twice, sorted, and nothing to a node that does not say it knows them', async () => {
    const [z, a] = [await service('Zebra', 2342), await service('Album', 2343)];
    await choose('entrance');
    for (const s of [z, a, z]) await made(s);
    const self = async (name) => JSON.stringify((await mapOf(name)).self);
    for (const name of ['door', 'entrance']) assert.strictEqual(await self(name), await self(name));
    assert.deepStrictEqual(
      (await selfOf('entrance')).pages.map((p) => p.name),
      [`album.${ENDING}`, `zebra.${ENDING}`]
    );
    const ids = (await selfOf('door')).links.map((l) => l.id);
    assert.deepStrictEqual(ids, [...ids].sort());
    assert.strictEqual(ids.length, 3);

    await change('nodes', "node_capabilities = array_remove(node_capabilities, 'door-links-v1')", 'door');
    assert.deepStrictEqual(await selfOf('door'), { pages: undefined, from: undefined, links: undefined });
    assert.strictEqual((await selfOf('entrance')).pages, undefined);
    assert.strictEqual((await list()).reason, 'old_program');
    assert.deepStrictEqual(about(await reaches(), 'entrance'), []);
    await change('nodes', `node_capabilities = '{${CAPABILITIES.door}}'`, 'door');
    await change('nodes', "node_capabilities = '{}'", 'entrance');
    assert.strictEqual((await selfOf('entrance')).pages, undefined);
    assert.deepStrictEqual(await selfOf('door'), {
      pages: undefined,
      from: [ADDRESS.entrance, 'fd00:60::2'],
      links: undefined
    });
    assert.deepStrictEqual(about(await reaches(), 'entrance'), []);
  });

  for (const value of ['open', 'deny']) {
    it(`leaves the entrance nothing but the pages with a link, with the default "${value}"`, async () => {
      await org(`default_policy = '${value}'`);
      const everyone = [{ subject: 'everyone', minutes: null }];
      const photos = await service('Photos', 2342, { access: everyone });
      // On a list as everybody, as a device and as a device of its person: all the same.
      const notes = await service('Notes', 2343, {
        access: [...everyone, { subject: 'device', id: idOf('entrance'), minutes: null }]
      });
      await service('Shell', 22, { node_id: idOf('entrance'), kind: 'ssh', page: false, access: everyone });
      const rest = about(await reaches(), 'entrance');
      assert.ok(rest.includes('entrance>door:2343') && rest.includes('laptop>entrance:22'));
      const others = (await reaches()).filter((line) => !line.includes('entrance'));

      await choose('entrance');
      assert.deepStrictEqual(about(await reaches(), 'entrance'), []);
      const { link } = await made(photos);
      assert.deepStrictEqual(about(await reaches(), 'entrance'), ['entrance>door:2342']);
      assert.deepStrictEqual(
        (await reaches()).filter((line) => !line.includes('entrance')),
        others
      );
      // A rule somebody writes does not open it.
      await AclEngine.createRule(
        { priority: 1, action: 'ACCEPT', protocol: 'ALL', source_cidr: '0.0.0.0/0', destination_cidr: '0.0.0.0/0' },
        { organizationId: ORG }
      );
      assert.deepStrictEqual(about(await reaches(), 'entrance'), ['entrance>door:2342']);
      const shown = (await call('admin', 'get', '/services')).body.services.find((s) => s.id === notes);
      const own = shown.access.find((g) => g.node_id === idOf('entrance'));
      assert.deepStrictEqual([own.devices, own.devices_open], [1, 0]);

      assert.strictEqual((await call('admin', 'delete', `/links/${link.id}`)).status, 204);
      assert.deepStrictEqual(about(await reaches(), 'entrance'), []);
      await pool.query('DELETE FROM acl_rules WHERE organization_id = $1', [ORG]);
      assert.strictEqual((await choose(null)).status, 200);
      // Shut until somebody opens it again, and then a device like the others.
      const { rows: was } = await pool.query(
        'SELECT is_quarantined AS shut, quarantine_reason AS why FROM nodes WHERE id = $1',
        [idOf('entrance')]
      );
      assert.ok(was[0].shut && /entrance for links/.test(was[0].why), JSON.stringify(was));
      assert.deepStrictEqual((await mapOf('entrance')).peers, []);
      assert.ok(!(await mapOf('door')).peers.some((p) => p.node_id === idOf('entrance')));
      assert.ok((await audited('NODE_QUARANTINE')).some((e) => e.target_id === idOf('entrance')));
      assert.strictEqual((await call('admin', 'post', `/nodes/${idOf('entrance')}/unquarantine`, {})).status, 200);
      assert.deepStrictEqual(about(await reaches(), 'entrance'), rest);
    });
  }

  it('is closed by a rule of an administrator, and says so', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    await AclEngine.createRule(
      {
        priority: 5,
        action: 'DROP',
        protocol: 'ALL',
        source_cidr: `${ADDRESS.entrance}/32`,
        destination_cidr: '0.0.0.0/0'
      },
      { organizationId: ORG }
    );
    assert.deepStrictEqual(about(await reaches(), 'entrance'), []);
    assert.strictEqual((await list()).links[0].open, false);
    const { reason, matched_rule } = await AclEngine.simulatePacket({
      source_ip: ADDRESS.entrance,
      destination_ip: ADDRESS.laptop,
      protocol: 'TCP',
      port: 80,
      organizationId: ORG
    });
    assert.deepStrictEqual([matched_rule, /entrance for links/.test(reason)], [null, true]);
    assert.ok(!JSON.stringify((await call('admin', 'get', '/acl/rules')).body).includes('"pass-'));
  });

  it('leaves the entrance out of whole home networks, on both sides', async () => {
    await change('nodes', 'lan_whole = TRUE', 'door');
    await change(
      'nodes',
      `lan_whole = TRUE, node_capabilities = node_capabilities || '{${WholeNetwork.CAPABILITY}}'`,
      'rented'
    );
    await change('nodes', `node_capabilities = node_capabilities || '{${WholeNetwork.CAPABILITY}}'`, 'door');
    for (const [name, node] of [
      ['Home', 'door'],
      ['Cellar', 'rented']
    ]) {
      const res = await call('admin', 'post', '/services', {
        node_id: idOf(node),
        name,
        kind: 'network',
        lan_network: '192.168.7.0/24',
        access: [{ subject: 'everyone', minutes: null }]
      });
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    }
    const plan = async (name) => (await WholeNetwork.planOf(ORG)).find((n) => n.name === name);
    assert.strictEqual((await plan('Home')).clients.has(idOf('rented')), true);
    assert.strictEqual((await plan('Cellar')).open, true);
    await choose('rented');
    assert.strictEqual((await plan('Home')).clients.has(idOf('rented')), false);
    assert.strictEqual((await plan('Home')).clients.has(idOf('laptop')), true);
    assert.strictEqual((await plan('Cellar')).open, false);
  });

  it('does not name an entrance that the administrator may not know of', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-link-vault', $1, 'Vault', 'vault', TRUE)`,
      [ORG]
    );
    await change('nodes', "compartment_id = 'cmp-link-vault'", 'entrance');
    const said = await list();
    assert.deepStrictEqual(said.entrance, { node_id: null, name: null, online: null, hidden: true });
    assert.ok(!said.can_be_entrance.some((n) => n.name === 'entrance'));
    // Another group of devices that is not connected: the wall between them holds for visitors too.
    assert.strictEqual(said.links[0].open, false);
    assert.deepStrictEqual(code(await choose('entrance')), [409, 'not_an_entrance']);
  });

  it('is for owners and administrators, each in their organisation, and never for a key of a program', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    const { link } = await made(photos);
    for (const who of ['network', 'auditor', 'member']) {
      for (const res of [
        await call(who, 'get', '/links'),
        await ask(photos, {}, who),
        await choose('rented', who),
        await call(who, 'delete', `/links/${link.id}`)
      ]) {
        assert.deepStrictEqual(code(res), [403, 'administrators_only'], who);
      }
    }
    const theirs = await list('stranger');
    assert.deepStrictEqual([theirs.links, theirs.can_be_entrance, theirs.entrance], [[], [], null]);
    assert.deepStrictEqual(code(await choose('entrance', 'stranger')), [409, 'not_an_entrance']);
    assert.strictEqual((await ask(photos, {}, 'stranger')).status, 409);
    assert.deepStrictEqual(code(await call('stranger', 'delete', `/links/${link.id}`)), [404, 'no_such_link']);

    const key = await call('admin', 'post', '/connect-keys', {
      name: 'program',
      can: ['services'],
      days: 30,
      current_password: PASSWORD
    });
    assert.strictEqual(key.status, 201, JSON.stringify(key.body));
    const token = JSON.stringify(key.body).match(/nnk_[A-Za-z0-9_-]+/)[0];
    for (const [method, url, body] of [
      ['get', '/links'],
      ['post', '/links', { service_id: photos, secret_sha256: secret(), minutes: 60, password: PASSWORD }],
      ['put', '/links/entrance', { node_id: null, password: PASSWORD }],
      ['delete', `/links/${link.id}`]
    ]) {
      const res = await request(app)[method](`/api${url}`).set('Authorization', `Bearer ${token}`).send(body);
      assert.ok([401, 403].includes(res.status), `${method} ${url}: ${res.status}`);
    }
    assert.strictEqual(await running(), 1);
  });

  it('asks for the password to open, and not to close', async () => {
    const photos = await service('Photos', 2342);
    assert.deepStrictEqual(code(await choose('entrance', 'admin', undefined)), [200, undefined]);
    await org('entrance_node_id = NULL');
    for (const [password, said] of [
      ['', 'own_password_needed'],
      ['no', 'own_password_wrong']
    ]) {
      assert.deepStrictEqual(code(await choose('entrance', 'admin', password)), [400, said]);
      assert.deepStrictEqual(code(await choose(null, 'admin', password)), [400, said]);
      assert.deepStrictEqual(code(await ask(photos, { password })), [400, said]);
    }
    assert.strictEqual((await audited('LINK_REJECTED')).length, 0); // written for the platform
    const { rowCount } = await pool.query("SELECT 1 FROM audit_events WHERE event_type = 'LINK_REJECTED'");
    assert.strictEqual(rowCount, 3);
  });

  it('has a right secret, an end, and is one of a few', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    for (const minutes of [14, 43201, 60.5, '60', null, undefined]) {
      assert.deepStrictEqual(code(await ask(photos, { minutes })), [400, 'invalid_minutes']);
    }
    for (const secret_sha256 of [undefined, 'ab', 'AB'.repeat(32), 'zz'.repeat(32), ['ab'.repeat(32)]]) {
      assert.deepStrictEqual(code(await ask(photos, { secret_sha256 })), [400, 'invalid_secret']);
    }
    assert.deepStrictEqual(code(await ask('svc-none')), [404, 'no_such_service']);
    assert.deepStrictEqual(code(await ask({ $ne: 1 })), [400, 'invalid_request']);
    const same = secret();
    await made(photos, { secret_sha256: same, minutes: 15 });
    assert.deepStrictEqual(code(await ask(photos, { secret_sha256: same })), [409, 'secret_in_use']);
    for (let i = 0; i < 4; i++) await made(photos, { minutes: 43200 });
    assert.deepStrictEqual(code(await ask(photos)), [409, 'too_many_links_for_service']);
    const more = [await service('Notes', 2343), await service('Films', 2344), await service('Music', 2345)];
    for (const id of more) for (let i = 0; i < 5; i++) await made(id);
    assert.deepStrictEqual(code(await ask(await service('Books', 2346))), [409, 'too_many_links']);
    // At the same moment too.
    await pool.query('UPDATE service_links SET ends_at = NOW() WHERE service_id = $1', [photos]);
    const all = await Promise.all(Array.from({ length: 8 }, () => ask(photos)));
    assert.strictEqual(all.filter((r) => r.status === 201).length, 5);
  });

  it('is refused while somebody else could read what passes, or the nodes would not hold to it', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    const isRefused = async (reason, undo) => {
      const said = await list();
      assert.deepStrictEqual([said.can_make, said.reason], [false, reason]);
      assert.deepStrictEqual(code(await ask(photos)), [409, reason]);
      assert.strictEqual((await selfOf('entrance')).pages, undefined, reason);
      assert.strictEqual((await selfOf('door')).links, undefined, reason);
      assert.deepStrictEqual(about(await reaches(), 'entrance'), [], reason);
      assert.strictEqual(said.links[0].open, false);
      await undo();
      assert.strictEqual((await list()).can_make, true, `after ${reason}`);
    };
    // What decides moves the version, or the nodes would go on.
    const moves = async (work) => {
      const before = await version();
      await work();
      assert.ok((await version()) > before, 'the nodes do not hear of it');
    };
    await moves(() => change('door_certificates', "other_records = '{issue letsencrypt.org}'"));
    await isRefused('foreign_certificates', () => change('door_certificates', "other_records = '{}'"));
    await moves(() => change('door_certificates', "accepted_records = '{issue letsencrypt.org}'"));
    await isRefused('foreign_certificates', () => change('door_certificates', 'accepted_records = NULL'));
    await moves(() => change('door_certificates', 'only_ours_for = NULL'));
    await isRefused('foreign_certificates', () => change('door_certificates', 'only_ours_for = name'));
    // An answer for the names of an earlier domain is none for those of today.
    await change('door_certificates', "only_ours_for = '*.old.example'");
    await isRefused('foreign_certificates', () => change('door_certificates', 'only_ours_for = name'));
    await moves(() => change('door_certificates', 'caa_too_old = TRUE'));
    await isRefused('records_unread', () => change('door_certificates', 'caa_too_old = FALSE'));
    await change('door_certificates', 'chain = NULL');
    await isRefused('no_certificate', () => change('door_certificates', "chain = 'chain'"));
    await org("search_domain = 'casa.internal'");
    await isRefused('no_door', () => org(`search_domain = '${ENDING}'`));
    await change('nodes', "node_capabilities = node_capabilities || '{signed-membership-v1}'", 'laptop');
    await isRefused('signed_list', () =>
      change('nodes', "node_capabilities = array_remove(node_capabilities, 'signed-membership-v1')", 'laptop')
    );
    await change('nodes', "is_quarantined = TRUE, quarantine_reason = 'x'", 'entrance');
    assert.strictEqual((await list()).entrance.unfit, 'blocked');
    await isRefused('no_entrance', () =>
      change('nodes', 'is_quarantined = FALSE, quarantine_reason = NULL', 'entrance')
    );
    assert.strictEqual((await list()).entrance.unfit, null);
    await change('nodes', "profile_gateway_endpoint = 'vpn.example.org:51820'", 'entrance');
    assert.strictEqual((await list()).entrance.unfit, 'gateway');
    await isRefused('no_entrance', () => change('nodes', 'profile_gateway_endpoint = NULL', 'entrance'));
    const { rows } = await pool.query('SELECT endpoints FROM nodes WHERE id = $1', [idOf('entrance')]);
    await pool.query('UPDATE nodes SET endpoints = (SELECT endpoints FROM nodes WHERE id = $2) WHERE id = $1', [
      idOf('entrance'),
      idOf('door')
    ]);
    await isRefused('same_machine', () =>
      pool.query('UPDATE nodes SET endpoints = $2 WHERE id = $1', [idOf('entrance'), JSON.stringify(rows[0].endpoints)])
    );
  });

  it('looks at the records again before it is made', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    caa = [];
    assert.deepStrictEqual(code(await ask(photos)), [409, 'foreign_certificates']);
    caa = Object.assign(new Error('silent'), { code: 'ETIMEOUT' });
    await change('door_certificates', 'only_ours_for = name');
    assert.deepStrictEqual(code(await ask(photos)), [409, 'dns_silent']);
    caa = [
      { critical: 0, issue: OURS },
      { critical: 0, issue: 'other.example' }
    ];
    await change('door_certificates', 'only_ours_for = name');
    assert.deepStrictEqual(code(await ask(photos)), [409, 'foreign_certificates']);
    // Accepted before, so that the look finds nothing wrong: still not alone.
    await change('door_certificates', "only_ours_for = name, other_records = '{}'");
    caa = [{ critical: 0, issue: OURS }];
    await made(photos);
  });

  it('looks at the records once a day while it runs, and lets nobody in while others may get a certificate', async () => {
    const seen = async (ago) =>
      ago
        ? change('door_certificates', `records_seen_at = NOW() - INTERVAL '${ago}'`)
        : (
            await pool.query(
              `SELECT EXTRACT(EPOCH FROM NOW() - records_seen_at) / 3600 AS hours FROM door_certificates WHERE organization_id = $1`,
              [ORG]
            )
          ).rows[0].hours;
    const given = async () => ((await selfOf('door')).links || []).length;
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await DoorCertificates.watchRecords();
    assert.strictEqual(await seen(), null, 'nobody asks without a link');
    await made(photos);
    await DoorCertificates.watchRecords();
    assert.ok(Number(await seen()) < 0.1);
    const other = [
      { critical: 0, issue: OURS },
      { critical: 0, issue: 'other.example' }
    ];
    caa = other;
    await DoorCertificates.watchRecords();
    assert.strictEqual(await given(), 1, 'not before a day is over');
    await seen('25 hours');
    // Name servers that do not answer close nothing, and are asked again in an hour.
    caa = Object.assign(new Error('silent'), { code: 'ETIMEOUT' });
    await DoorCertificates.watchRecords();
    assert.deepStrictEqual([await given(), Math.round(Number(await seen()))], [1, 23]);
    caa = other;
    await seen('25 hours');
    const before = await version();
    await DoorCertificates.watchRecords();
    assert.strictEqual(await given(), 0);
    assert.ok((await version()) > before);
    assert.strictEqual((await list()).reason, 'foreign_certificates');
    assert.strictEqual(Math.round(Number(await seen())), 23, 'and again in an hour');
    caa = [{ critical: 0, issue: OURS }];
    await seen('25 hours');
    await DoorCertificates.watchRecords();
    assert.strictEqual(await given(), 1);
    // A clock that was ahead.
    await seen('-3 days');
    caa = other;
    await DoorCertificates.watchRecords();
    assert.strictEqual(await given(), 0);
  });

  it('asks the CAA records alone who may get a certificate, whatever else is wrong with the names', async () => {
    const silent = Object.assign(new Error('silent'), { code: 'ETIMEOUT' });
    const ours = caa;
    const theirs = cname;
    const given = async () => ((await selfOf('door')).links || []).length;
    const watch = async () => {
      await change('door_certificates', "records_seen_at = NOW() - INTERVAL '25 hours'");
      await DoorCertificates.watchRecords();
      return given();
    };
    const problem = async () =>
      (await pool.query('SELECT problem FROM door_certificates WHERE organization_id = $1', [ORG])).rows[0].problem;
    await choose('entrance');
    await made(await service('Photos', 2342));
    // A missing CNAME holds up a renewal, and lets nobody in.
    cname = [];
    assert.deepStrictEqual([await watch(), await problem()], [1, 'no_cname']);
    // Both gone, as after a move to another provider.
    caa = [];
    assert.deepStrictEqual([await watch(), await problem()], [0, 'no_cname']);
    cname = theirs;
    caa = ours;
    assert.strictEqual(await watch(), 1);
    // The CAA goes first, then the CNAME.
    caa = [];
    assert.deepStrictEqual([await watch(), await problem()], [0, 'no_caa']);
    cname = [];
    assert.deepStrictEqual([await watch(), await problem()], [0, 'no_cname']);
    cname = theirs;
    assert.strictEqual(await watch(), 0);
    // Silence is no answer, also when somebody asks for a look.
    caa = silent;
    assert.deepStrictEqual(await DoorCertificates.check(ORG), { problem: 'dns_silent', accepted: null });
    assert.deepStrictEqual([await given(), await watch()], [0, 0]);
    // What the CAA says counts also when the CNAME cannot be asked.
    caa = ours;
    cname = silent;
    assert.strictEqual(await watch(), 1);
    caa = [];
    assert.strictEqual(await watch(), 0);
  });

  it('is not given out after three days in which nobody could read the records, and again after a look', async () => {
    const ours = caa;
    const given = async () => ((await selfOf('door')).links || []).length;
    const watch = async (read) => {
      await change(
        'door_certificates',
        `records_seen_at = NOW() - INTERVAL '25 hours'${read ? `, caa_read_at = NOW() - INTERVAL '${read}'` : ''}`
      );
      await DoorCertificates.watchRecords();
      return given();
    };
    await choose('entrance');
    const { link } = await made(await service('Photos', 2342));
    caa = Object.assign(new Error('silent'), { code: 'ETIMEOUT' });
    assert.strictEqual(await watch('71 hours'), 1);
    const before = await version();
    assert.strictEqual(await watch('73 hours'), 0);
    assert.ok((await version()) > before);
    assert.strictEqual((await list()).reason, 'records_unread');
    assert.strictEqual(await running(), 1, 'the link is still there');
    // Also without a link, or the page would say so for ever.
    await pool.query('UPDATE service_links SET ends_at = NOW() WHERE id = $1', [link.id]);
    caa = ours;
    await watch();
    assert.strictEqual((await list()).can_make, true);
  });

  it('has an entrance on a machine of its own, as far as that can be known', async () => {
    assert.deepStrictEqual(code(await choose('door')), [409, 'same_machine']);
    assert.deepStrictEqual(code(await choose('laptop')), [409, 'not_an_entrance']);
    assert.deepStrictEqual(code(await call('admin', 'put', '/links/entrance', { password: PASSWORD })), [
      400,
      'invalid_request'
    ]);
    // Behind the address of the door.
    await change(
      'nodes',
      `endpoints = '[{"ip_address": "${SEEN_AT.door}", "port": 1, "protocol": "udp", "is_stun_discovered": true}]'`,
      'rented'
    );
    assert.deepStrictEqual(code(await choose('rented')), [409, 'same_machine']);
    assert.ok(!(await list()).can_be_entrance.some((n) => n.name === 'rented'));
    // At the address of this server: written as an address, or as a name.
    for (const [url, endpoint] of [
      [`https://${SEEN_AT.entrance}:8443/v4/control`, ''],
      ['', `${SEEN_AT.entrance}:51820`]
    ]) {
      Object.assign(config, { CONTROL_PLANE_URL: url, SERVER_ENDPOINT: endpoint });
      assert.deepStrictEqual(code(await choose('entrance')), [409, 'same_machine']);
    }
    Object.assign(config, { CONTROL_PLANE_URL: 'https://198.51.100.77/v4/control', SERVER_ENDPOINT: '' });
    assert.strictEqual((await choose('entrance')).body.entrance.same_as_console, false);
    // One that has moved in beside it since.
    config.CONTROL_PLANE_URL = `https://${SEEN_AT.entrance}/`;
    assert.strictEqual((await list()).reason, 'same_machine');
    assert.deepStrictEqual(code(await ask(await service('Notes', 2343))), [409, 'same_machine']);
    config.CONTROL_PLANE_URL = '';
    // Nothing to compare is said, not guessed.
    await change('nodes', "endpoints = '[]'", 'entrance');
    const { entrance, can_make: can } = await list();
    assert.deepStrictEqual([entrance.same_as_door, entrance.same_as_console, can], [null, null, true]);
    const { dns: record } = await made(await service('Photos', 2342));
    assert.strictEqual(record.value, null);
    // Nor does the entrance become the door.
    await change('nodes', "node_capabilities = node_capabilities || '{https-door-v1}'", 'entrance');
    const door = await call('admin', 'put', '/services/door', {
      node_id: idOf('entrance'),
      current_password: PASSWORD
    });
    assert.deepStrictEqual(code(door), [409, 'same_machine']);
  });

  it('opens a page and nothing that manages, holds files or signs in', async () => {
    await choose('entrance');
    const refused = async (why, name, port, more) => {
      const res = await ask(await service(name, port, more));
      assert.deepStrictEqual([...code(res), res.body.why], [400, 'not_for_a_link', why], name);
    };
    await refused('manages', 'Proxmox', 3001);
    await refused('manages', 'Boxes', 3002, { description: 'The Portainer of the house' });
    await refused('manages', 'Something', 3003, { dns_label: 'nero-id' });
    await refused('manages', 'Machines', 3004, { lan_host: '192.168.7.50', lan_port: 8006, port: undefined });
    for (const [i, name] of [
      'Pi hole',
      'home-assistant',
      'Vaultwarden',
      'Nginx Proxy Manager',
      'Authentik'
    ].entries()) {
      await refused('manages', name, 3011 + i);
    }
    await refused('manages', 'The way in', 81);
    config.CONTROL_PLANE_URL = `https://rete.${ENDING}/v4/control`;
    await refused('console', 'Rete', 3005);
    config.CONTROL_PLANE_URL = 'https://192.168.7.60/v4/control';
    await refused('console', 'House', 3105, { lan_host: '192.168.7.60', lan_port: 3105, port: undefined });
    assert.strictEqual((await call('admin', 'get', '/links')).headers['x-nero-console'], '1');
    await pool.query(
      `INSERT INTO organization_oidc_configs (id, organization_id, issuer_url, client_id, client_secret, enabled)
       VALUES ('oidc-link', $1, $2, 'x', 'x', FALSE)`,
      [ORG, `https://chi.${ENDING}/realm`]
    );
    await refused('sign_in', 'Chi', 3006);
    const files = await service('Cupboard', 3007);
    await pool.query(
      `INSERT INTO space_providers (id, organization_id, name, host, max_gib, service_id, token_hash)
       VALUES ('spp-link', $1, 'x', 'x', 1, $2, 'x')`,
      [ORG, files]
    );
    assert.strictEqual((await ask(files)).body.why, 'files');
    const shell = await service('Shell', 22, { kind: 'ssh', page: false });
    assert.deepStrictEqual(code(await ask(shell)), [409, 'not_a_page']);
    assert.deepStrictEqual(code(await ask(await service('Plain', 3008, { page: false }))), [409, 'not_a_page']);
    // One that becomes such a page later.
    const photos = await service('Photos', 2342);
    await made(photos);
    assert.strictEqual(await Links.endExpired(), 0);
    await call('admin', 'put', `/services/${photos}`, { name: 'Portainer' });
    assert.strictEqual(await Links.endExpired(), 1);
  });

  it('ends when the entrance goes to another organisation, which gets it blocked', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    const { rows } = await pool.query('SELECT * FROM nodes WHERE id = $1', [idOf('entrance')]);
    try {
      await change('nodes', `organization_id = '${OTHER}'`, 'entrance');
      const now = await pool.query('SELECT is_quarantined, is_healthy, quarantine_reason FROM nodes WHERE id = $1', [
        idOf('entrance')
      ]);
      assert.deepStrictEqual(now.rows[0], {
        is_quarantined: true,
        is_healthy: false,
        quarantine_reason: 'it was the entrance for links'
      });
      assert.strictEqual((await list()).entrance, null);
      assert.strictEqual(await running(), 0);
      await change('nodes', `organization_id = '${OTHER}'`, 'laptop');
      const laptop = await pool.query('SELECT is_quarantined FROM nodes WHERE id = $1', [idOf('laptop')]);
      assert.strictEqual(laptop.rows[0].is_quarantined, false, 'any other device moves as it is');
    } finally {
      await change('nodes', `organization_id = '${ORG}'`, 'laptop');
      await pool.query(
        'UPDATE nodes SET organization_id = $2, is_quarantined = FALSE, is_healthy = $3, quarantine_reason = NULL WHERE id = $1',
        [idOf('entrance'), ORG, rows[0].is_healthy]
      );
    }
  });

  it('ends at its time, once, whoever looks', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    const { link } = await made(photos);
    await made(photos);
    await pool.query("UPDATE service_links SET ends_at = NOW() - INTERVAL '1 second' WHERE id = $1", [link.id]);
    assert.strictEqual((await list()).links.length, 1);
    const before = await version();
    const ended = await Promise.all([Links.endExpired(), Links.endExpired(), Links.endExpired()]);
    assert.strictEqual(
      ended.reduce((a, b) => a + b),
      1
    );
    assert.ok((await version()) > before);
    assert.strictEqual((await selfOf('door')).links.length, 1);
    const entries = (await audited('LINK_ENDED')).filter((e) => JSON.stringify(e).includes(link.id));
    assert.strictEqual(entries.length, 1);
    const still = await version();
    assert.strictEqual(await Links.endExpired(), 0);
    assert.strictEqual(await version(), still);
  });

  it('ends with its maker, its page and its entrance, and the nodes hear of it at once', async () => {
    const photos = await service('Photos', 2342);
    const ends = async (work) => {
      const { rows } = await pool.query('SELECT entrance_node_id FROM organizations WHERE id = $1', [ORG]);
      if (!rows[0].entrance_node_id) {
        // The one that was the entrance before is blocked.
        await call('admin', 'post', `/nodes/${idOf('entrance')}/unquarantine`, {});
        assert.strictEqual((await choose('entrance')).status, 200);
      }
      const res = await ask(photos);
      assert.strictEqual(res.status, 201, JSON.stringify(res.body));
      const before = await version();
      await work();
      assert.strictEqual(await running(), 0, String(work));
      assert.ok((await version()) > before);
      await Links.endExpired();
      assert.strictEqual((await pool.query('SELECT 1 FROM service_links')).rowCount, 0);
    };
    const put = (body) => async () =>
      assert.strictEqual((await call('admin', 'put', `/services/${photos}`, body)).status, 200);
    await ends(put({ port: 2399 }));
    await ends(put({ page: false }));
    await put({ page: true })();
    await ends(() => choose('rented'));
    await ends(() => choose(null));
    await ends(() => pool.query('DELETE FROM nodes WHERE id = $1', [idOf('entrance')]));
    assert.strictEqual((await list()).reason, 'no_entrance');
    await call('admin', 'post', `/nodes/${idOf('rented')}/unquarantine`, {});
    assert.strictEqual((await choose('rented')).status, 200);
    await ends(() => pool.query("UPDATE memberships SET role = 'member' WHERE user_id = 'usr-link-admin'"));
    await pool.query("UPDATE memberships SET role = 'admin' WHERE user_id = 'usr-link-admin'");
    await ends(() => pool.query("UPDATE users SET status = 'suspended' WHERE id = 'usr-link-admin'"));
    // A change that is none of those leaves it.
    await pool.query("UPDATE users SET status = 'active' WHERE id = 'usr-link-admin'");
    await made(photos);
    await put({ name: 'Pictures', description: 'of the party' })();
    assert.strictEqual(await Links.endExpired(), 0);
    assert.strictEqual(await running(), 1);
    await pool.query("DELETE FROM users WHERE id = 'usr-link-admin'");
    assert.strictEqual(await running(), 0);
    assert.strictEqual(await Links.endExpired(), 1);
  });

  it('goes with its service, and is not given out while the door is closed', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    await call('admin', 'put', '/services/door', { node_id: null });
    assert.strictEqual((await selfOf('entrance')).pages, undefined);
    assert.deepStrictEqual([(await list()).reason, about(await reaches(), 'entrance')], ['no_door', []]);
    await call('admin', 'put', '/services/door', { node_id: idOf('door'), current_password: PASSWORD });
    assert.strictEqual((await selfOf('entrance')).pages.length, 1);
    assert.strictEqual((await call('admin', 'delete', `/services/${photos}`)).status, 200);
    assert.strictEqual((await pool.query('SELECT 1 FROM service_links')).rowCount, 0);
    assert.strictEqual((await selfOf('entrance')).pages, undefined);
  });

  it('does not come back with a restored database', async (t) => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    await made(photos);
    if (settle() === null) return t.skip('no psql here');
    assert.strictEqual(await running(), 1, 'a server that was only off keeps its links');
    settle('--restored');
    assert.deepStrictEqual([await running(), (await selfOf('door')).links], [0, undefined]);
  });

  it('says when it was last used, as its own door says it, and tells the administrators of the first time', async () => {
    const photos = await service('Photos', 2342);
    await choose('entrance');
    const { link } = await made(photos);
    const last = async () => (await list()).links[0].last_used_at;
    const minute = (ago) => `${new Date(Date.now() - ago * 60_000).toISOString().slice(0, 16)}:00Z`;
    const beat = async (name, at, id = link.id) => {
      const { credential } = await NodeCredentialService.mintCredential(idOf(name));
      const res = await request(app)
        .post('/v4/control/heartbeat')
        .set('Authorization', `Bearer ${credential}`)
        .send({ node_id: idOf(name), link_uses: [{ id, at }] });
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    };
    const news = async () =>
      (
        await pool.query(`SELECT * FROM (${AlertService.OPEN}) o WHERE organization_id = $3`, [
          true,
          AlertService.EXIT_ROLES,
          ORG
        ])
      ).rows
        .filter((o) => o.kind === 'link-used')
        .map((o) => o.subject);
    await beat('entrance', minute(1));
    await beat('laptop', minute(1));
    await beat('door', minute(1), 'lnk-none');
    assert.deepStrictEqual([await last(), await news()], [null, []]);
    const at = minute(3);
    const before = await version();
    await beat('door', at);
    assert.strictEqual(await last(), new Date(at).toISOString());
    assert.strictEqual(await version(), before, 'every use would send all nodes for a new map');
    await beat('door', minute(9));
    assert.strictEqual(await last(), new Date(at).toISOString());
    await beat('door', minute(-600));
    assert.ok(new Date(await last()) <= new Date());
    assert.deepStrictEqual(await news(), [`link-used:${link.id}`]);
  });

  it('is not refused by a policy test that nothing breaks, and is by one it breaks', async () => {
    const photos = await service('Photos', 2342);
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('apt-link', $1, $2, $3, 'TCP', 2342, 'DROP')`,
      [ORG, ADDRESS.entrance, ADDRESS.door]
    );
    assert.strictEqual((await choose('entrance')).status, 200);
    const res = await ask(photos);
    assert.deepStrictEqual([res.status, res.body.error], [409, 'policy_tests_failed']);
    assert.strictEqual((await pool.query('SELECT 1 FROM service_links')).rowCount, 0);
  });
});
