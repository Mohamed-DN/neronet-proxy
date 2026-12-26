// Whole home networks (ADR 0061): who carries one, who may use it, where its addresses are, and what the rules keep closed.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const { vipFromOffset } = require('../utils/crypto');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const AlertService = require('../services/AlertService');
const NetmapService = require('../services/NetmapService');
const RevocationEngine = require('../services/RevocationEngine');
const ServiceAccess = require('../services/ServiceAccess');
const SignedDeviceList = require('../services/SignedDeviceList');
const WholeNetwork = require('../services/WholeNetwork');

const ORG = 'org-homes';
const HOME = '192.168.1.0/24';
const PHONE = '100.64.50.100';
/** What a node reports: its address at home, and the one the relays see the home at. */
const seenAt = (outside, inside = '192.168.1.7') =>
  JSON.stringify([
    { ip_address: outside, port: 51820, protocol: 'udp', is_stun_discovered: true },
    { ip_address: inside, port: 51820, protocol: 'udp', is_stun_discovered: false }
  ]);

describe('whole home networks', () => {
  let db;
  let pool;
  let app;
  const as = {};

  /** A device. One that carries its network says so itself, as at registration. */
  const device = (id, address, extra = {}) => {
    const row = {
      id,
      name: id,
      user_id: 'usr-hm-admin',
      organization_id: ORG,
      overlay_ipv4: address,
      overlay_ipv6: `fd7a:115c:a1e0::${crypto.randomBytes(2).toString('hex')}:${crypto.randomBytes(2).toString('hex')}`,
      public_key: crypto.randomBytes(32).toString('hex'),
      is_healthy: true,
      last_heartbeat: new Date(),
      node_capabilities: [WholeNetwork.CAPABILITY],
      endpoints: seenAt('203.0.113.7'),
      ...extra
    };
    const names = Object.keys(row);
    return pool.query(
      `INSERT INTO nodes (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row)
    );
  };
  const carrier = (id, address, extra = {}) => device(id, address, { lan_whole: true, lan_networks: [HOME], ...extra });

  const call = (method, path, body, who = 'admin') =>
    request(app)[method](`/api/services${path}`).set(as[who]).send(body);
  const open = (node, name, extra = {}) =>
    call('post', '', { node_id: node, name, kind: 'network', lan_network: HOME, ...extra });
  const opened = async (...args) => {
    const res = await open(...args);
    assert.strictEqual(res.status, 201, JSON.stringify(res.body));
    return res.body.service;
  };
  const map = (id) => NetmapService.buildNetmap(id);
  const peer = (doc, id) => doc.peers.find((p) => p.node_id === id);
  const forEver = (subject, id) => ({ subject, id, minutes: null });

  before(async () => {
    db = await setupTestDatabase();
    pool = db.pool;
    app = createApp();
    await pool.query(
      `INSERT INTO organizations (id, name, slug, default_policy) VALUES ($1, 'Homes', 'homes', 'open')`,
      [ORG]
    );
    for (const [name, role] of [
      ['admin', 'admin'],
      ['anna', 'member']
    ]) {
      const id = `usr-hm-${name}`;
      const platform = role === 'admin' ? 'admin' : 'user';
      await pool.query(
        `INSERT INTO users (id, username, email, password_hash, role, organization_id) VALUES ($1, $1, $1, 'x', $2, $3)`,
        [id, platform, ORG]
      );
      await pool.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${id}`,
        id,
        ORG,
        role
      ]);
      const token = await issueConsoleTestToken({ sub: id, id, username: id, role: platform, organization_id: ORG });
      as[name] = { Authorization: `Bearer ${token}` };
    }
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM acl_rules');
    for (const table of ['services', 'compartments', 'nodes']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = $1`, [ORG]);
    }
    await pool.query(`UPDATE organizations SET default_policy = 'open' WHERE id = $1`, [ORG]);
    // Five homes. The first is the gateway of the phone.
    await carrier('home-1', '100.64.50.1', {
      profile_gateway_endpoint: 'gw.example:51820',
      is_default_profile_gateway: true
    });
    for (const n of [2, 3, 4, 5]) await carrier(`home-${n}`, `100.64.50.${n}`);
    await device('phone', PHONE, {
      device_kind: 'profile',
      preshared_key: crypto.randomBytes(32).toString('base64'),
      person_user_id: 'usr-hm-anna',
      person_source: 'assigned',
      node_capabilities: []
    });
    await device('laptop', '100.64.50.101');
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  it('gives five equal networks five ranges, and one phone all of them through its gateway', async () => {
    const ranges = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const service = await opened(`home-${n}`, `Casa ${n}`, {
        access: [forEver('user', 'usr-hm-anna')],
        lan_names: [{ name: 'NAS', host: '192.168.1.50' }]
      });
      ranges.push(service.mapped_network);
    }
    assert.deepStrictEqual(ranges, [
      '100.112.1.0/24',
      '100.113.1.0/24',
      '100.114.1.0/24',
      '100.115.1.0/24',
      '100.116.1.0/24'
    ]);

    const gateway = await map('home-1');
    const phone = peer(gateway, 'phone');
    assert.deepStrictEqual(
      phone.lan_access.map((a) => a.mapped),
      ranges
    );
    assert.deepStrictEqual(phone.lan_access[1].names, [{ name: 'nas.casa-2.homes.neronet', address: '100.113.1.50' }]);
    assert.deepStrictEqual(gateway.self.lan_networks, [
      { network: HOME, mapped: ranges[0], clients: [{ node_id: 'phone', addresses: [PHONE] }] }
    ]);
    for (const n of [2, 3, 4, 5]) {
      assert.ok(peer(gateway, `home-${n}`).allowed_ips.includes(ranges[n - 1]), `home ${n}`);
      const home = await map(`home-${n}`);
      assert.deepStrictEqual(home.self.lan_networks[0].clients, [{ node_id: 'phone', addresses: [PHONE] }]);
      assert.ok(peer(home, 'home-1').allowed_ips.includes(`${PHONE}/32`));
      assert.strictEqual(home.self.lan_access, undefined, 'a home may not use the others');
      assert.ok(!home.peers.some((p) => p.allowed_ips.some((a) => a.startsWith('100.11'))));
    }
    // Nothing of a home gets to a device that is not on a list.
    const laptop = await map('laptop');
    assert.strictEqual(laptop.self.lan_access, undefined);
    assert.ok(!JSON.stringify(laptop).includes('100.11'));
    // The rules between devices are what they were.
    assert.ok((await AclEngine.listRules(ORG)).length === 0);
  });

  it('reaches a home although the access rules join neither the device nor the gateway with it', async () => {
    await pool.query(`UPDATE organizations SET default_policy = 'deny' WHERE id = $1`, [ORG]);
    await opened('home-2', 'Casa', { access: [forEver('device', 'phone'), forEver('device', 'laptop')] });
    const gateway = await map('home-1');
    assert.deepStrictEqual(peer(gateway, 'home-2').allowed_ips, ['100.112.1.0/24'], 'the network, not the device');
    assert.deepStrictEqual(peer(await map('home-2'), 'laptop').allowed_ips, ['100.64.50.101/32']);
    const laptop = await map('laptop');
    assert.deepStrictEqual(peer(laptop, 'home-2').allowed_ips, ['100.112.1.0/24']);
    assert.deepStrictEqual(laptop.self.lan_access, [{ mapped: '100.112.1.0/24' }]);
    assert.deepStrictEqual(laptop.acl.outbound_rules, []);
  });

  it('is open to nobody at first, and closes again with the access', async () => {
    const service = await opened('home-2', 'Casa');
    assert.deepStrictEqual((await map('home-2')).self.lan_networks[0].clients, []);
    const given = await call('post', `/${service.id}/access`, { ...forEver('device', 'laptop'), minutes: 15 });
    assert.strictEqual(given.status, 201);
    assert.strictEqual((await map('home-2')).self.lan_networks[0].clients.length, 1);
    await pool.query("UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second'");
    const { version } = await map('home-2');
    await ServiceAccess.endExpired();
    const later = await map('home-2');
    assert.deepStrictEqual(later.self.lan_networks[0].clients, []);
    assert.ok(later.version > version);
    assert.strictEqual((await map('laptop')).self.lan_access, undefined);
  });

  it('does not name a device whose key was taken back to the one that carries a home', async () => {
    await opened('home-2', 'Second', { access: [forEver('device', 'laptop')] });
    const clients = async () => (await map('home-2')).self.lan_networks[0].clients.length;
    assert.strictEqual(await clients(), 1);
    await RevocationEngine.revokeNodeKeys(['laptop'], { reason: 'app_suspended:test', actorId: 'usr-hm-admin' });
    assert.strictEqual(await clients(), 0);
    await pool.query("UPDATE revoked_keys SET expires_at = NOW() - INTERVAL '1 second'");
    assert.strictEqual(await clients(), 1, 'one that has run out holds nobody back');
    await pool.query('DELETE FROM revoked_keys');
    assert.strictEqual(await clients(), 1);
  });

  it('takes only what the machine offers whole', async () => {
    await device('printer-only', '100.64.50.20', { lan_networks: [HOME] });
    await device('old', '100.64.50.21', { lan_whole: true, lan_networks: [HOME], node_capabilities: ['lan-share-v1'] });
    for (const [node, extra, status, code] of [
      ['printer-only', {}, 409, 'network_not_offered'],
      ['old', {}, 409, 'network_not_offered'],
      ['laptop', {}, 409, 'network_not_offered'],
      ['nobody', {}, 404, 'no_such_device'],
      ['home-2', { lan_network: '192.168.0.0/16' }, 409, 'network_not_offered'],
      ['home-2', { lan_network: '10.0.0.0/8' }, 400, 'network_too_large'],
      ['home-2', { lan_network: '192.168.1' }, 400, 'invalid_network'],
      ['home-2', { lan_network: undefined }, 400, 'invalid_network'],
      ['home-2', { name: '家' }, 400, 'invalid_name'],
      ['home-2', { lan_names: [{ name: 'nas', host: '192.168.2.5' }] }, 400, 'outside_home_network'],
      ['home-2', { lan_names: [{ name: 'nas', host: '192.168.1.255' }] }, 400, 'outside_home_network'],
      ['home-2', { lan_names: [{ name: '-', host: '192.168.1.5' }] }, 400, 'invalid_names'],
      ['home-2', { lan_names: 'nas' }, 400, 'invalid_names'],
      [
        'home-2',
        {
          lan_names: [
            { name: 'NAS', host: '192.168.1.5' },
            { name: 'nas', host: '192.168.1.6' }
          ]
        },
        400,
        'invalid_names'
      ]
    ]) {
      const res = await open(node, 'Casa', extra);
      assert.deepStrictEqual([res.status, res.body.code], [status, code], `${node} ${JSON.stringify(extra)}`);
    }
    await opened('home-2', 'Casa');
    assert.strictEqual((await open('home-2', 'Again')).body.code, 'network_has_service');
    assert.strictEqual((await open('home-3', 'casa')).body.code, 'network_name_taken');
    assert.strictEqual((await call('post', '', {}, 'anna')).status, 403);
    // The machine takes its word back: the network closes, whatever the list says.
    await pool.query("UPDATE nodes SET lan_whole = FALSE WHERE id = 'home-2'");
    assert.strictEqual((await map('home-2')).self.lan_networks, undefined);
  });

  it('keeps closed what a stored rule closes', () => {
    const service = { lan_network: HOME, mapped_network: '100.113.1.0/24' };
    const rule = (action, destination, extra = {}) => ({
      action,
      source_cidr: `${PHONE}/32`,
      destination_cidr: destination,
      protocol: 'ALL',
      ...extra
    });
    const all = { protocol: 'ALL', port_start: 0, port_end: 65535 };
    const judge = (...rules) => WholeNetwork.rulesFor(rules, PHONE, service, ['100.64.50.2', '100.64.50.3']);
    const ssh = { protocol: 'TCP', port_start: 22, port_end: 22 };
    const closed = (cidr, extra = {}) => ({ cidr, ...all, ...extra, action: 'DROP' });
    const open = (cidr) => ({ cidr, ...all, action: 'ACCEPT' });
    for (const [why, rules, want] of [
      ['no rule', [], []],
      ['a rule for others', [rule('DROP', HOME, { source_cidr: '100.64.50.101/32' })], []],
      ['a rule about other addresses', [rule('DROP', '192.168.2.0/24'), rule('DROP', '100.64.50.9/32')], []],
      [
        'the router, by its address at home',
        [rule('DROP', '192.168.1.1/32')],
        [{ cidr: '100.113.1.1/32', ...all, action: 'DROP' }]
      ],
      [
        'the router, by its address in the mesh',
        [rule('DROP', '100.113.1.1/32')],
        [{ cidr: '100.113.1.1/32', ...all, action: 'DROP' }]
      ],
      ['half of it', [rule('DROP', '192.168.1.128/25')], [{ cidr: '100.113.1.128/25', ...all, action: 'DROP' }]],
      [
        'one port everywhere',
        [rule('DROP', '0.0.0.0/0', { protocol: 'TCP', port_start: 22, port_end: 22 })],
        [{ cidr: '100.113.1.0/24', protocol: 'TCP', port_start: 22, port_end: 22, action: 'DROP' }]
      ],
      ['everything', [rule('DROP', '0.0.0.0/0')], null],
      ['the network at home', [rule('DROP', '192.168.0.0/16')], null],
      ['the device that carries it', [rule('DROP', '100.64.50.2/32')], null],
      ['the other device of that home', [rule('DROP', '100.64.50.3/32')], null],
      [
        'one port of the device that carries it',
        [rule('DROP', '100.64.50.2/32', { protocol: 'TCP', port_start: 22, port_end: 22 })],
        []
      ],
      ['let in first, then everything closed', [rule('ACCEPT', '0.0.0.0/0'), rule('DROP', '0.0.0.0/0')], []],
      [
        'one thing let in, then everything closed',
        [rule('ACCEPT', '192.168.1.50/32'), rule('DROP', '0.0.0.0/0')],
        [
          { cidr: '100.113.1.50/32', ...all, action: 'ACCEPT' },
          { cidr: '100.113.1.0/24', ...all, action: 'DROP' }
        ]
      ],
      ['one port of any', [rule('DROP', 'any', ssh)], [closed('100.113.1.0/24', ssh)]],
      ['one protocol of *', [rule('DROP', '*', { protocol: 'UDP' })], [closed('100.113.1.0/24', { protocol: 'UDP' })]],
      ['any', [rule('DROP', 'any')], null],
      ['a rule that is switched off', [rule('DROP', 'any', { enabled: false })], []],
      // Letting somebody at the device says nothing about the home behind it.
      ...['100.64.50.2/31', '100.64.0.0/10'].flatMap((devices) => [
        [
          `${devices} let in, the router closed`,
          [rule('ACCEPT', devices), rule('DROP', '192.168.1.1/32')],
          [closed('100.113.1.1/32'), open('100.113.1.0/24')]
        ],
        [`${devices} let in, the home closed`, [rule('ACCEPT', devices), rule('DROP', HOME)], null],
        [`${devices} let in, everything else closed`, [rule('ACCEPT', devices), rule('DROP', '0.0.0.0/0')], null],
        [`${devices} let in, then the device closed`, [rule('ACCEPT', devices), rule('DROP', '100.64.50.2/32')], []],
        [
          `${devices} let in, one thing too, the rest of the home closed`,
          [rule('ACCEPT', devices), rule('ACCEPT', '192.168.1.50/32'), rule('DROP', HOME)],
          [open('100.113.1.50/32'), closed('100.113.1.0/24')]
        ]
      ]),
      [
        'everything let in, the router closed',
        [rule('ACCEPT', '0.0.0.0/0'), rule('DROP', '192.168.1.1/32')],
        [closed('100.113.1.1/32'), open('100.113.1.0/24')]
      ],
      [
        'a port closed everywhere before the thing is let in',
        [rule('DROP', 'any', ssh), rule('ACCEPT', '192.168.1.50/32'), rule('DROP', HOME)],
        [closed('100.113.1.0/24', ssh), open('100.113.1.50/32'), closed('100.113.1.0/24')]
      ]
    ]) {
      assert.deepStrictEqual(judge(...rules), want, why);
    }
  });

  it('says which rule keeps a device out, and which are in another subnet', async () => {
    const service = await opened('home-2', 'Casa', {
      access: [forEver('device', 'phone'), forEver('device', 'laptop')]
    });
    const id = await AclEngine.createRule({
      organization_id: ORG,
      priority: 5,
      source_cidr: `${PHONE}/32`,
      destination_cidr: '100.64.50.2/32',
      protocol: 'ALL',
      action: 'DROP',
      description: 'no phones'
    });
    await pool.query("INSERT INTO compartments (id, organization_id, name, slug) VALUES ('cmp-x', $1, 'X', 'x')", [
      ORG
    ]);
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-x' WHERE id = 'laptop'");
    const [listed] = (await call('get', '')).body.services;
    assert.strictEqual(listed.id, service.id);
    const of = (node) => listed.access.find((a) => a.node_id === node);
    assert.deepStrictEqual(
      [of('phone').devices_open, of('phone').kept_out_by_rule],
      [0, { id, description: 'no phones' }]
    );
    assert.deepStrictEqual([of('laptop').devices_open, of('laptop').other_subnet], [0, true]);
    assert.deepStrictEqual((await map('home-2')).self.lan_networks[0].clients, []);
    assert.strictEqual(peer(await map('home-1'), 'phone').lan_access, undefined);
  });

  it('says which device needs a newer NeroNet first: for a phone, its gateway', async () => {
    const service = await opened('home-2', 'Casa', { access: [forEver('device', 'phone')] });
    const outdated = async () => {
      const { body } = await call('get', '');
      const [grant] = body.services.find((s) => s.id === service.id).access;
      return [grant.devices_open, grant.outdated];
    };
    assert.deepStrictEqual(await outdated(), [1, []]);
    await pool.query("UPDATE nodes SET node_capabilities = '{}' WHERE id = 'home-1'");
    assert.deepStrictEqual(await outdated(), [0, ['home-1']]);
    // A gateway in a hidden sub-network has no name for whoever may not know of it: the phone's stands there.
    await pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-vault', $1, 'V', 'vault', TRUE)",
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-vault' WHERE id = 'home-1'");
    assert.deepStrictEqual(await outdated(), [0, ['phone']]);
  });

  it('answers the simulator about an address of a home as the nodes would', async () => {
    await opened('home-2', 'Casa', { access: [forEver('device', 'phone')] });
    const rule = await AclEngine.createRule({
      organization_id: ORG,
      priority: 5,
      source_cidr: '0.0.0.0/0',
      destination_cidr: '192.168.1.1/32',
      protocol: 'ALL',
      action: 'DROP'
    });
    for (const [why, source, destination, protocol, verdict, by] of [
      ['a thing', PHONE, '100.112.1.50', 'TCP', 'ACCEPT', null],
      ['the router, closed by its address at home', PHONE, '100.112.1.1', 'TCP', 'DROP', rule],
      ['somebody who is not on the list', '100.64.50.101', '100.112.1.50', 'TCP', 'DROP', null],
      ['a ping', PHONE, '100.112.1.50', 'ICMP', 'DROP', null],
      ['a range that stands for no home', PHONE, '100.113.1.50', 'TCP', 'DROP', null],
      ['a home that calls', '100.112.1.50', PHONE, 'TCP', 'DROP', null]
    ]) {
      const got = await AclEngine.simulatePacket({
        source_ip: source,
        destination_ip: destination,
        protocol,
        port: 443,
        defaultPolicy: 'open',
        organizationId: ORG
      });
      assert.deepStrictEqual([got.verdict, got.matched_rule?.id ?? null], [verdict, by], why);
    }
  });

  it('judges a device of a hidden subnet only for who may see it, and takes policy tests about what is seen', async () => {
    await opened('home-2', 'Casa', { access: [forEver('device', 'phone')] });
    await pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden)
       VALUES ('cmp-h', $1, 'H', 'h', TRUE), ('cmp-${ORG}', $1, 'Main', 'main', FALSE) ON CONFLICT DO NOTHING`,
      [ORG]
    );
    await pool.query(
      `INSERT INTO compartment_peerings (id, organization_id, src_compartment_id, dst_compartment_id, policy)
       VALUES ('peer-h', $1, 'cmp-${ORG}', 'cmp-h', 'allow')`,
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-h' WHERE id = 'phone'");
    const say = async (source_ip, accessTier) => {
      const packet = { source_ip, destination_ip: '100.112.1.50', protocol: 'TCP', port: 443 };
      const { verdict, reason } = await AclEngine.simulatePacket({ ...packet, organizationId: ORG, accessTier });
      return { verdict, reason };
    };
    assert.strictEqual((await say(PHONE, 'root')).verdict, 'ACCEPT');
    assert.deepStrictEqual(await say(PHONE), await say('100.64.50.200'));

    const guard = require('../services/AclPolicyGuard');
    const wanted = { destination_ip: '100.112.1.50', protocol: 'TCP', port: 443 };
    for (const source_ip of [PHONE, '100.64.50.200']) {
      await assert.rejects(guard.createTest(ORG, { ...wanted, source_ip, expect: 'ACCEPT' }), {
        code: 'no_such_address'
      });
    }
    await guard.createTest(ORG, { ...wanted, source_ip: '100.64.50.101', expect: 'DROP' });
    await pool.query('DELETE FROM acl_policy_tests WHERE organization_id = $1', [ORG]);
  });

  it('gives a home no range that a device is in', async () => {
    await device('imported', '100.112.1.9');
    assert.strictEqual((await opened('home-2', 'Casa')).mapped_network, '100.113.1.0/24');
  });

  it('leaves a device in another place out of it', async () => {
    const service = await opened('home-2', 'Casa');
    const seen = (id, outside) =>
      pool.query('UPDATE nodes SET endpoints = $2::jsonb WHERE id = $1', [id, outside ? seenAt(outside) : '[]']);
    const silent = () =>
      pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '2 minutes' WHERE id = 'home-2'");
    const beside = async () => (await call('get', '')).body.services[0].carriers.map((c) => c.beside);
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    await silent();
    // With the same addresses at home, a stranger's network would answer in its place.
    for (const outside of ['198.51.100.9', null]) {
      await seen('home-3', outside);
      assert.deepStrictEqual(await WholeNetwork.takeOver(), [], `seen at ${outside}`);
      assert.deepStrictEqual(await beside(), [true, false]);
    }
    // Two devices behind the same kind of router are not in the same place for that.
    await seen('home-2', '10.0.0.1');
    await seen('home-3', '10.0.0.1');
    assert.deepStrictEqual(await WholeNetwork.takeOver(), []);

    await seen('home-2', '203.0.113.7');
    await seen('home-3', '198.51.100.9');
    assert.strictEqual((await call('delete', `/${service.id}/devices/home-2`)).body.code, 'other_place');
    await seen('home-3', '203.0.113.7');
    assert.deepStrictEqual(await beside(), [true, true]);
    assert.strictEqual((await WholeNetwork.takeOver()).length, 1);
  });

  it('goes on although a device reported an address that is none', async () => {
    assert.deepStrictEqual(
      NetmapService.validateEndpoints(
        ['1:2', '::::', '1:2:3:4:5:6:7:8:9', '2001:DB8::7'].map((ip_address) => ({ ip_address, port: 5 }))
      ).endpoints.map((e) => e.ip_address),
      ['2001:db8::7']
    );
    // One stored before that was checked.
    const bad = JSON.stringify([{ ip_address: '1:2', port: 5, protocol: 'udp', is_stun_discovered: true }]);
    const broken = await opened('home-2', 'Casa rotta');
    const service = await opened('home-4', 'Casa');
    assert.strictEqual((await call('post', `/${broken.id}/devices`, { node_id: 'home-3' })).status, 201);
    assert.strictEqual((await call('post', `/${service.id}/devices`, { node_id: 'home-5' })).status, 201);
    await pool.query("UPDATE nodes SET endpoints = $1 WHERE id IN ('home-2', 'home-3')", [bad]);
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '5 minutes' WHERE id IN ('home-2', 'home-4')");
    await WholeNetwork.takeOver();
    const { rows } = await pool.query('SELECT node_id FROM services WHERE id = $1', [service.id]);
    assert.strictEqual(rows[0].node_id, 'home-5');
    assert.strictEqual((await call('get', '')).status, 200);
    await pool.query("DELETE FROM nodes WHERE id = 'home-2'");
  });

  it('asks the policy tests about a home as it will be, so access can always be taken away', async () => {
    const service = await opened('home-2', 'Casa', { access: [forEver('device', 'phone')] });
    const t = {
      source_ip: '100.64.50.101',
      destination_ip: '100.112.1.50',
      protocol: 'TCP',
      port: 445,
      expect: 'DROP'
    };
    const test = await AclPolicyGuard.createTest(ORG, t, 'usr-hm-admin');
    const give = () => call('post', `/${service.id}/access`, forEver('device', 'laptop'));
    const refused = await give();
    assert.strictEqual(refused.status, 409, JSON.stringify(refused.body));
    await AclPolicyGuard.deleteTest(ORG, test.id);
    const given = await give();
    assert.strictEqual(given.status, 201, JSON.stringify(given.body));
    const { id: access } = given.body.access;
    // Broken by a change that asked nobody: it can still be put right.
    await pool.query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect)
       VALUES ('apt-home', $1, $2, $3, 'TCP', 445, 'DROP')`,
      [ORG, t.source_ip, t.destination_ip]
    );
    try {
      assert.ok((await call('delete', `/${service.id}/access/${access}`)).status < 300);
      assert.ok((await call('delete', `/${service.id}`)).status < 300);
    } finally {
      await AclPolicyGuard.deleteTest(ORG, 'apt-home');
    }
  });

  it('goes with its last device in the home, not to one elsewhere', async () => {
    const service = await opened('home-2', 'Casa');
    for (const id of ['home-3', 'home-4', 'home-5']) await call('post', `/${service.id}/devices`, { node_id: id });
    await pool.query("UPDATE nodes SET endpoints = $1::jsonb WHERE id = 'home-3'", [seenAt('198.51.100.9')]);
    // The older of the two at home has not been heard for a while.
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '1 hour' WHERE id = 'home-4'");
    const carries = async () => (await pool.query('SELECT node_id FROM services WHERE id = $1', [service.id])).rows;
    await pool.query("DELETE FROM nodes WHERE id = 'home-2'");
    assert.deepStrictEqual(await carries(), [{ node_id: 'home-5' }]);
    assert.strictEqual((await call('delete', `/${service.id}/devices/home-5`)).status, 200);
    assert.deepStrictEqual(await carries(), [{ node_id: 'home-4' }]);
    await pool.query("DELETE FROM nodes WHERE id = 'home-4'");
    assert.deepStrictEqual(await carries(), []);
  });

  it('never leaves a network with a device that was taken off it', async () => {
    const service = await opened('home-2', 'Casa');
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    for (let round = 0; round < 25; round++) {
      await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '2 minutes' WHERE id = 'home-2'");
      await Promise.all([
        WholeNetwork.takeOver(),
        call('delete', `/${service.id}/devices/home-3`),
        WholeNetwork.takeOver()
      ]);
      const { rows } = await pool.query(
        'SELECT s.node_id, ARRAY(SELECT node_id FROM service_carriers WHERE service_id = s.id)::text[] AS of FROM services s'
      );
      assert.ok(rows[0].of.includes(rows[0].node_id), `round ${round}: ${rows[0].node_id} of ${rows[0].of}`);
      await pool.query("UPDATE nodes SET last_heartbeat = NOW() WHERE id = 'home-2'");
      for (const id of ['home-2', 'home-3']) await call('post', `/${service.id}/devices`, { node_id: id });
      await pool.query("UPDATE services SET node_id = 'home-2'");
    }
    // One that an earlier version left behind is put right.
    await pool.query("DELETE FROM service_carriers WHERE node_id = 'home-2'");
    assert.strictEqual((await WholeNetwork.takeOver()).length, 1);
  });

  it('says nothing about a device in a hidden subnet', async () => {
    const service = await opened('home-2', 'Casa');
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    await pool.query(
      "INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ('cmp-h', $1, 'H', 'h', TRUE)",
      [ORG]
    );
    await pool.query("UPDATE nodes SET compartment_id = 'cmp-h' WHERE id = 'home-3'");
    const { status, body } = await call('delete', `/${service.id}/devices/home-3`);
    assert.deepStrictEqual([status, body.code], [404, 'no_such_device']);
  });

  it('rings for the device that carries a home, not for those that stand by', async () => {
    const service = await opened('home-2', 'Casa');
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '1 day' WHERE id IN ('home-2', 'home-3')");
    const { rows } = await pool.query(AlertService.OPEN, [true, []]);
    const silent = rows.filter((r) => r.kind === 'silent').map((r) => r.subject);
    assert.deepStrictEqual(silent, ['silent:home-2']);
  });

  it('hands the network to another device of the home, and leaves it there', async () => {
    const service = await opened('home-2', 'Casa', { access: [forEver('device', 'laptop')] });
    assert.strictEqual(
      (await call('post', `/${service.id}/devices`, { node_id: 'laptop' })).body.code,
      'network_not_offered'
    );
    assert.strictEqual((await call('post', `/${service.id}/devices`, { node_id: 'home-3' })).status, 201);
    assert.deepStrictEqual(await WholeNetwork.takeOver(), [], 'the first one answers');
    assert.strictEqual((await map('home-3')).self.lan_networks, undefined, 'one device carries it');

    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '2 minutes' WHERE id = 'home-2'");
    const { version } = await map('laptop');
    assert.strictEqual((await WholeNetwork.takeOver()).length, 1);
    const laptop = await map('laptop');
    assert.ok(laptop.version > version);
    assert.ok(peer(laptop, 'home-3').allowed_ips.includes('100.112.1.0/24'), 'the same addresses as before');
    assert.ok(!peer(laptop, 'home-2').allowed_ips.includes('100.112.1.0/24'));
    assert.strictEqual((await map('home-2')).self.lan_networks, undefined);

    await pool.query("UPDATE nodes SET last_heartbeat = NOW() WHERE id = 'home-2'");
    assert.deepStrictEqual(await WholeNetwork.takeOver(), [], 'back again, it waits');
    const [listed] = (await call('get', '')).body.services;
    assert.deepStrictEqual(
      listed.carriers.map((c) => [c.node_id, c.active, c.offers, c.online]),
      [
        ['home-2', false, true, true],
        ['home-3', true, true, true]
      ]
    );
    // With nobody left who answers it stays where it is.
    await pool.query("UPDATE nodes SET last_heartbeat = NOW() - INTERVAL '2 minutes' WHERE organization_id = $1", [
      ORG
    ]);
    assert.deepStrictEqual(await WholeNetwork.takeOver(), []);

    await pool.query("DELETE FROM nodes WHERE id = 'home-3'");
    const after = await pool.query('SELECT node_id FROM services WHERE id = $1', [service.id]);
    assert.deepStrictEqual(after.rows, [{ node_id: 'home-2' }], 'a removed device does not take the home along');
    assert.strictEqual((await call('delete', `/${service.id}/devices/home-2`)).body.code, 'last_device');
    await pool.query("DELETE FROM nodes WHERE id = 'home-2'");
    assert.strictEqual((await pool.query('SELECT 1 FROM services WHERE id = $1', [service.id])).rowCount, 0);
  });

  it('gives the network on when its device leaves the home', async () => {
    const service = await opened('home-2', 'Casa');
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    assert.strictEqual((await call('delete', `/${service.id}/devices/home-2`)).status, 200);
    assert.strictEqual((await map('home-3')).self.lan_networks.length, 1);
    assert.strictEqual((await call('delete', `/${service.id}/devices/home-2`)).body.code, 'no_such_device');
  });

  it('changes what a home is called, and nothing else of it', async () => {
    const service = await opened('home-2', 'Casa');
    const change = (body) => call('put', `/${service.id}`, body);
    const things = [{ name: 'Tele del salotto', host: '192.168.1.7' }];
    const res = await change({ name: 'Nonna', lan_names: things, requestable: true });
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    assert.deepStrictEqual(res.body.service.lan_names, [{ name: 'tele-del-salotto', host: '192.168.1.7' }]);
    for (const body of [
      { port: 80 },
      { kind: 'web' },
      { lan_network: '192.168.1.0/25' },
      { lan_host: '192.168.1.3' }
    ]) {
      assert.strictEqual((await change(body)).status, 400, JSON.stringify(body));
    }
    const web = await call('post', '', { node_id: 'home-2', name: 'Web', port: 80 });
    assert.strictEqual((await call('put', `/${web.body.service.id}`, { kind: 'network' })).status, 400);
    assert.strictEqual((await call('put', `/${web.body.service.id}`, { lan_names: things })).status, 400);
  });

  it('shows a person where the things of a home are', async () => {
    await opened('home-2', 'Casa', {
      access: [forEver('user', 'usr-hm-anna')],
      lan_names: [{ name: 'nas', host: '192.168.1.50' }]
    });
    const [mine] = (await call('get', '/mine', undefined, 'anna')).body.services;
    assert.deepStrictEqual(mine.home, {
      network: HOME,
      mapped: '100.112.1.0/24',
      things: [{ name: 'nas', host: 'nas.casa.homes.neronet', home_address: '192.168.1.50', address: '100.112.1.50' }]
    });
    assert.strictEqual(mine.available, true);
    assert.strictEqual((await call('get', '/mine')).body.services.length, 0);
  });

  it('puts the range on the list the owner signs, for each device of the home', async () => {
    const service = await opened('home-2', 'Casa');
    await call('post', `/${service.id}/devices`, { node_id: 'home-3' });
    const { devices } = await SignedDeviceList.exportFor(ORG);
    const routes = (id) => devices.find((d) => d.node_id === id).routes;
    assert.deepStrictEqual(
      [routes('home-2'), routes('home-3'), routes('home-4')],
      [['100.112.1.0/24'], ['100.112.1.0/24'], undefined]
    );
    // A node that checks the list and does not know homes yet would refuse all of it.
    await pool.query("UPDATE nodes SET node_capabilities = '{signed-membership-v1}' WHERE id = 'laptop'");
    const before = await SignedDeviceList.exportFor(ORG);
    assert.ok(before.devices.every((d) => !d.routes));
    assert.deepStrictEqual(before.homes_wait_for, ['laptop']);
  });

  it('gives no device an address that stands for a home', () => {
    assert.strictEqual(vipFromOffset(48 * 65536 - 2).overlayIpv4, '100.111.255.254');
    assert.strictEqual(vipFromOffset(48 * 65536 - 2).exhausted, false);
    assert.strictEqual(vipFromOffset(48 * 65536 + 5).exhausted, true);
  });
});
