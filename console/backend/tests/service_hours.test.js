// Access that holds only at some hours (ADR 0091): what the database takes for outside, that whoever judges says the same,
// and what the sweep writes.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const request = require('supertest');
const { setupTestDatabase } = require('./helpers/db');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { settleAuditWrites } = require('../utils/audit');
const { createApp } = require('../server');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { openRanges } = require('../services/AclImpact');
const NetmapService = require('../services/NetmapService');
const ServiceAccess = require('../services/ServiceAccess');
const WholeNetwork = require('../services/WholeNetwork');

const ORG = 'org-hrs';
const ADDRESS = { nas: '100.64.70.1', phone: '100.64.70.2', pc: '100.64.70.3', tv: '100.64.70.4' };
const PORT = 2342;
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
const ROME = 'Europe/Rome';

describe('hours of an access', () => {
  let db;
  let pool;
  let app;
  const as = {};

  before(async () => {
    db = await setupTestDatabase('service_hours');
    ({ pool } = db);
    app = createApp();
    await pool.query("INSERT INTO organizations (id, name, slug) VALUES ($1, 'Hours', 'hours')", [ORG]);
    for (const [name, role] of [
      ['admin', 'admin'],
      ['anna', 'member'],
      ['bruno', 'member']
    ]) {
      const id = `usr-hrs-${name}`;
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
    for (const table of ['services', 'acl_rules', 'access_groups', 'nodes']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = $1`, [ORG]);
    }
    // Open: without the block of a service everybody would get in.
    await pool.query("UPDATE organizations SET default_policy = 'open' WHERE id = $1", [ORG]);
    for (const [name, person] of [
      ['nas', null],
      ['phone', 'usr-hrs-anna'],
      ['pc', 'usr-hrs-bruno'],
      ['tv', null]
    ]) {
      await pool.query(
        `INSERT INTO nodes (id, organization_id, name, overlay_ipv4, overlay_ipv6, public_key, role, is_healthy,
                            person_user_id, user_id, lan_whole, lan_networks, node_capabilities)
         VALUES ($1, $2, $1, $3, $4, $1, 'CLIENT_ORIGIN', TRUE, $5, 'usr-hrs-admin', $6, $7, $8)`,
        [
          name,
          ORG,
          ADDRESS[name],
          `fd00:70::${ADDRESS[name].split('.')[3]}`,
          person,
          name === 'nas',
          name === 'nas' ? ['192.168.7.0/24'] : [],
          [WholeNetwork.CAPABILITY]
        ]
      );
    }
  });

  after(async () => {
    await settleAuditWrites();
    if (db) await db.cleanup();
  });

  const call = (method, path, body, who = 'admin') => request(app)[method](`/api${path}`).set(as[who]).send(body);
  const ok = async (promise, status = 201) => {
    const res = await promise;
    assert.strictEqual(res.status, status, JSON.stringify(res.body));
    return res.body;
  };
  const make = async (access = [], more = {}) =>
    (await ok(call('post', '/services', { node_id: 'nas', name: 'Photos', kind: 'web', port: PORT, access, ...more })))
      .service.id;
  const mine = async (who = 'anna') => (await ok(call('get', '/services/mine', undefined, who), 200)).services[0];
  const listed = async () => (await ok(call('get', '/services'), 200)).services[0].access;
  const version = async () => Number(await AclEngine.getEpoch('acl'));
  const grants = async () => (await pool.query('SELECT * FROM service_grants ORDER BY id')).rows;

  const utcDay = (offset = 0) => ((new Date(Date.now() + offset * 86400e3).getUTCDay() + 6) % 7) + 1;
  /** Hours that surely hold now, and hours that surely do not, whenever this runs. */
  const OPEN = { hours: { days: EVERY_DAY, from: '00:00', to: '00:00' }, time_zone: 'UTC' };
  const shut = () => ({ hours: { days: [utcDay(3)], from: '00:00', to: '12:00' }, time_zone: 'UTC' });
  /** The time comes: from now on the hours of every entry are others, and nobody has looked yet. */
  const comes = ({ hours, time_zone }) =>
    pool.query('UPDATE service_grants SET hours_days = $1, hours_from = $2, hours_to = $3, time_zone = $4', [
      hours.days,
      hours.from,
      hours.to,
      time_zone
    ]);
  const forEver = (subject, id, when = {}) => ({ subject, id, minutes: null, ...when });

  /** Who opens the port of the service: as the nodes are told, the simulator, the preview and the policy tests say it. */
  async function getIn() {
    const rules = await AclEngine.listRules(ORG);
    const defaultPolicy = await AclPolicyGuard.defaultPolicyOf(ORG);
    const open = AclEngine.opensByDefault(rules, defaultPolicy);
    const found = [];
    for (const from of ['pc', 'phone', 'tv']) {
      const word = async (self, peer, side) =>
        (await AclEngine.compilePolicyFor(self))[side].find(
          (r) =>
            r.allowed_peer_vip === ADDRESS[peer] &&
            ['ALL', 'TCP'].includes(r.protocol) &&
            r.port_ranges.some((p) => PORT >= p.start && PORT <= p.end)
        )?.action === 'ACCEPT';
      const packet = { source_ip: ADDRESS[from], destination_ip: ADDRESS.nas, protocol: 'TCP', port: PORT };
      const said = await AclEngine.simulatePacket({ ...packet, organizationId: ORG, defaultPolicy });
      const [broken] = await AclPolicyGuard.failingTests({
        organizationId: ORG,
        rules,
        defaultPolicy,
        tests: [{ ...packet, expect: 'ACCEPT' }]
      });
      const preview = openRanges(rules, open, packet.source_ip, packet.destination_ip, 'TCP').some(
        (r) => PORT >= (r.port_start ?? r.start) && PORT <= (r.port_end ?? r.end)
      );
      const sends = await word(from, 'nas', 'outbound_rules');
      const takes = await word('nas', from, 'inbound_rules');
      assert.deepStrictEqual(
        [takes, said.verdict === 'ACCEPT', !broken, preview],
        [sends, sends, sends, sends],
        `${from}: not everybody says the same`
      );
      if (sends) found.push(from);
    }
    return found;
  }

  it('are told by the clock on the wall of their time zone', async () => {
    const WORK = [[1, 2, 3, 4, 5], '09:00', '17:00'];
    const NIGHT = [[7], '22:00', '06:00'];
    const NEW_YORK = 'America/New_York';
    // 2026-01-05 is a Monday. Rome is one hour ahead of UTC in winter and two in summer, New York five and four behind.
    for (const [[days, from, to], zone, at, inside] of [
      [WORK, ROME, '2026-01-05T07:59:59.999Z', false],
      [WORK, ROME, '2026-01-05T08:00Z', true],
      [WORK, ROME, '2026-01-05T15:59:59.999Z', true],
      [WORK, ROME, '2026-01-05T16:00Z', false],
      [WORK, ROME, '2026-07-06T07:00Z', true],
      [WORK, ROME, '2026-07-06T15:00Z', false],
      [WORK, ROME, '2026-01-09T10:00Z', true],
      [WORK, ROME, '2026-01-10T10:00Z', false],
      [WORK, ROME, '2026-01-11T10:00Z', false],
      [WORK, NEW_YORK, '2026-01-05T13:59Z', false],
      [WORK, NEW_YORK, '2026-01-05T14:00Z', true],
      [WORK, 'Asia/Kolkata', '2026-01-05T03:29Z', false],
      [WORK, 'Asia/Kolkata', '2026-01-05T03:30Z', true],
      // From Sunday evening to Monday morning: the hours are of the Sunday.
      [NIGHT, ROME, '2026-01-04T04:00Z', false],
      [NIGHT, ROME, '2026-01-04T20:59Z', false],
      [NIGHT, ROME, '2026-01-04T21:00Z', true],
      [NIGHT, ROME, '2026-01-04T23:30Z', true],
      [NIGHT, ROME, '2026-01-05T04:59Z', true],
      [NIGHT, ROME, '2026-01-05T05:00Z', false],
      [NIGHT, ROME, '2026-01-05T21:30Z', false],
      [[[3], '18:00', '00:00'], ROME, '2026-01-07T22:59Z', true],
      [[[3], '18:00', '00:00'], ROME, '2026-01-07T23:00Z', false],
      // From a time to the same: until then on the next day.
      [[[6], '00:00', '00:00'], ROME, '2026-01-09T22:59Z', false],
      [[[6], '00:00', '00:00'], ROME, '2026-01-09T23:00Z', true],
      [[[6], '00:00', '00:00'], ROME, '2026-01-10T22:59Z', true],
      [[[6], '00:00', '00:00'], ROME, '2026-01-10T23:00Z', false],
      [[[6], '08:00', '08:00'], ROME, '2026-01-10T06:59Z', false],
      [[[6], '08:00', '08:00'], ROME, '2026-01-10T07:00Z', true],
      [[[6], '08:00', '08:00'], ROME, '2026-01-11T06:59Z', true],
      [[[6], '08:00', '08:00'], ROME, '2026-01-11T07:00Z', false],
      // Rome, 29 March: after 01:59 comes 03:00 (01:00 UTC). What begins at 02:30 begins then, what ends at 02:30 ends then,
      // and what lies between does not come.
      [[[7], '02:30', '05:00'], ROME, '2026-03-29T00:59Z', false],
      [[[7], '02:30', '05:00'], ROME, '2026-03-29T01:00Z', true],
      [[[7], '02:30', '05:00'], ROME, '2026-03-29T03:00Z', false],
      [[[7], '01:00', '02:30'], ROME, '2026-03-29T00:59Z', true],
      [[[7], '01:00', '02:30'], ROME, '2026-03-29T01:00Z', false],
      [[[7], '02:10', '02:40'], ROME, '2026-03-29T00:59Z', false],
      [[[7], '02:10', '02:40'], ROME, '2026-03-29T01:00Z', false],
      [[[6], '22:00', '06:00'], ROME, '2026-03-29T03:59Z', true],
      [[[6], '22:00', '06:00'], ROME, '2026-03-29T04:00Z', false],
      // Rome, 25 October: after 02:59 comes 02:00 again (01:00 UTC). 02:30 comes twice, and counts twice.
      [[[7], '02:30', '05:00'], ROME, '2026-10-25T00:29Z', false],
      [[[7], '02:30', '05:00'], ROME, '2026-10-25T00:30Z', true],
      [[[7], '02:30', '05:00'], ROME, '2026-10-25T01:00Z', false],
      [[[7], '02:30', '05:00'], ROME, '2026-10-25T01:30Z', true],
      [[[7], '01:00', '02:30'], ROME, '2026-10-25T00:29Z', true],
      [[[7], '01:00', '02:30'], ROME, '2026-10-25T00:30Z', false],
      [[[7], '01:00', '02:30'], ROME, '2026-10-25T01:00Z', true],
      [[[7], '01:00', '02:30'], ROME, '2026-10-25T01:30Z', false],
      [[[6], '22:00', '06:00'], ROME, '2026-10-25T04:59Z', true],
      [[[6], '22:00', '06:00'], ROME, '2026-10-25T05:00Z', false],
      // New York, 8 March (07:00 UTC) and 1 November (06:00 UTC), where 01:30 is what comes twice.
      [[[7], '02:30', '05:00'], NEW_YORK, '2026-03-08T06:59Z', false],
      [[[7], '02:30', '05:00'], NEW_YORK, '2026-03-08T07:00Z', true],
      [[[7], '02:30', '05:00'], NEW_YORK, '2026-03-08T09:00Z', false],
      [[[7], '01:30', '05:00'], NEW_YORK, '2026-11-01T05:29Z', false],
      [[[7], '01:30', '05:00'], NEW_YORK, '2026-11-01T05:30Z', true],
      [[[7], '01:30', '05:00'], NEW_YORK, '2026-11-01T06:00Z', false],
      [[[7], '01:30', '05:00'], NEW_YORK, '2026-11-01T06:30Z', true],
      [[[7], '01:30', '05:00'], NEW_YORK, '2026-11-01T10:00Z', false],
      // A zone that is not known any more closes, and stops nobody else.
      [[EVERY_DAY, '00:00', '00:00'], 'Mars/Base', '2026-01-05T10:00Z', false],
      [[null, null, null], null, '2026-01-05T10:00Z', true]
    ]) {
      const { rows } = await pool.query('SELECT service_hours_outside($1, $2, $3, $4, $5) AS outside', [
        days,
        from,
        to,
        zone,
        at
      ]);
      assert.strictEqual(rows[0].outside, !inside, `${days} ${from} to ${to} in ${zone} at ${at}`);
    }
    // Whole days leave no moment out, the nights of the clock change either.
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE service_hours_outside('{1,2,3,4,5,6,7}', '08:00', '08:00', $1, at))::int AS out
         FROM generate_series(timestamptz '2026-01-01Z', '2026-12-31Z', INTERVAL '15 minutes') AS at`,
      [ROME]
    );
    assert.deepStrictEqual(rows[0], { n: 34945, out: 0 });
  });

  it('close next at the first moment outside them: hours that touch are one, and some never close', async () => {
    const DAYS = [1, 2, 3, 4, 5];
    // The week of Monday 2026-01-05, and the nights in which the clocks of Rome change.
    for (const [[days, from, to], at, closes] of [
      [[DAYS, '09:00', '17:00'], '2026-01-05T10:00Z', '2026-01-05T16:00Z'],
      [[DAYS, '09:00', '17:00'], '2026-01-05T17:00Z', null],
      [[DAYS, '09:00', '09:00'], '2026-01-05T10:00Z', '2026-01-10T08:00Z'],
      [[[1, 3], '09:00', '09:00'], '2026-01-05T10:00Z', '2026-01-06T08:00Z'],
      [[EVERY_DAY, '09:00', '09:00'], '2026-01-05T10:00Z', null],
      [[EVERY_DAY, '09:00', '08:59'], '2026-01-05T10:00Z', '2026-01-06T07:59Z'],
      [[[7], '22:00', '06:00'], '2026-01-04T22:00Z', '2026-01-05T05:00Z'],
      [[[3], '18:00', '00:00'], '2026-01-07T18:00Z', '2026-01-07T23:00Z'],
      [[[7], '01:00', '02:30'], '2026-03-29T00:30Z', '2026-03-29T01:00Z'],
      [[[6], '22:00', '06:00'], '2026-03-28T22:00Z', '2026-03-29T04:00Z'],
      [[EVERY_DAY, '02:30', '02:00'], '2026-03-28T10:00Z', '2026-03-30T00:00Z'],
      [[[7], '02:30', '05:00'], '2026-10-25T00:40Z', '2026-10-25T01:00Z'],
      [[[7], '02:30', '05:00'], '2026-10-25T01:40Z', '2026-10-25T04:00Z'],
      [[[7], '01:00', '02:30'], '2026-10-25T00:00Z', '2026-10-25T00:30Z'],
      [[[7], '01:00', '02:30'], '2026-10-25T01:00Z', '2026-10-25T01:30Z']
    ]) {
      const { rows } = await pool.query('SELECT service_hours_closes($1, $2, $3, $4, $5) AS closes', [
        days,
        from,
        to,
        ROME,
        at
      ]);
      assert.strictEqual(
        rows[0].closes?.toISOString() ?? null,
        closes && new Date(closes).toISOString(),
        `${days} ${from} to ${to} at ${at}`
      );
    }
    // Between a moment and what is told for it there is no other moment outside.
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS wrong FROM unnest(ARRAY['Europe/Rome', 'America/New_York', 'Australia/Lord_Howe']) z,
              (VALUES ('{1,2,3,4,5}'::smallint[], '09:00'::time, '09:00'::time), ('{7}', '02:10', '02:40'),
                      ('{6,7}', '22:00', '02:30')) h(d, f, t),
              generate_series(timestamptz '2026-10-02Z', '2026-11-03Z', INTERVAL '437 minutes') AS at,
              service_hours_closes(d, f, t, z, at) AS closes
        WHERE NOT service_hours_outside(d, f, t, z, at) AND (closes IS NULL OR NOT service_hours_outside(d, f, t, z, closes)
              OR EXISTS (SELECT 1 FROM generate_series(at, closes - INTERVAL '1 second', INTERVAL '10 minutes') m
                          WHERE service_hours_outside(d, f, t, z, m)))`
    );
    assert.deepStrictEqual(rows, [{ wrong: 0 }]);
  });

  /** Hours that hold now and close in the next two days, whenever this runs. */
  const closing = () => ({ hours: { days: [utcDay(-1), utcDay()], from: '00:00', to: '00:00' }, time_zone: 'UTC' });
  const midnight = () => `${new Date(Date.now() + 86400e3).toISOString().slice(0, 10)}T00:00:00Z`;
  const knowsEnds = (...names) =>
    pool.query('UPDATE nodes SET node_capabilities = $2 WHERE id = ANY($1)', [
      names,
      [WholeNetwork.CAPABILITY, 'rule-end-v1']
    ]);

  it('are told to the nodes with their next end, the last one of all ways in, and to those only that know it', async () => {
    const id = await make([forEver('user', 'usr-hrs-anna', closing())]);
    const give = (entry) => ok(call('post', `/services/${id}/access`, entry));
    const told = async (self = 'nas', side = 'inbound_rules') =>
      (await NetmapService.buildNetmap(self)).acl[side]
        .filter((r) => r.action === 'ACCEPT' && r.port_ranges[0].start === PORT)
        .map((r) => r.until);
    assert.deepStrictEqual(await told(), [undefined]);
    await knowsEnds('nas', 'phone');
    assert.deepStrictEqual([await told(), await told('phone', 'outbound_rules')], [[midnight()], [midnight()]]);
    assert.strictEqual(
      JSON.stringify(await NetmapService.buildNetmap('nas')),
      JSON.stringify(await NetmapService.buildNetmap('nas'))
    );
    for (const said of [await AclEngine.compilePolicyFor('nas'), await AclEngine.compilePreview('nas')]) {
      assert.ok(!JSON.stringify(said).includes('until'), 'the pages compare rules, not ends');
    }

    // An end before the hours close, and a longer way in beside it.
    await give({ subject: 'user', id: 'usr-hrs-anna', minutes: 15, ...closing() });
    await pool.query("UPDATE service_grants SET expires_at = NOW() + INTERVAL '1 second'");
    const { rows } = await pool.query("SELECT date_trunc('second', expires_at) AS at FROM service_grants");
    assert.deepStrictEqual(await told(), [rows[0].at.toISOString().replace('.000', '')]);
    await give(forEver('device', 'phone', closing()));
    assert.deepStrictEqual(await told(), [midnight()], 'the last end counts');
    await give(forEver('user', 'usr-hrs-anna', closing()));
    assert.deepStrictEqual(await told(), [midnight()], 'given again it has its end at once');
    await give(forEver('everyone', undefined, OPEN));
    assert.deepStrictEqual(await told(), [undefined, undefined, undefined], 'one way without an end is none');
  });

  it('are told with a home network and with the people who may ask for a screen', async () => {
    await make([forEver('user', 'usr-hrs-anna', closing()), forEver('device', 'tv')], {
      kind: 'network',
      lan_network: '192.168.7.0/24',
      name: 'Home'
    });
    await make([forEver('user', 'usr-hrs-anna', closing())], { kind: 'desktop', port: 7610, name: 'Screen' });
    const told = async () => {
      const { self } = await NetmapService.buildNetmap('nas');
      const [access] = (await NetmapService.buildNetmap('phone')).self.lan_access;
      return [
        self.lan_networks[0].clients.map((c) => [c.node_id, c.until]),
        self.shared_screen.people[0].until,
        access.until
      ];
    };
    assert.deepStrictEqual(await told(), [
      [
        ['phone', undefined],
        ['tv', undefined]
      ],
      undefined,
      undefined
    ]);
    await knowsEnds('nas', 'phone');
    assert.deepStrictEqual(await told(), [
      [
        ['phone', midnight()],
        ['tv', undefined]
      ],
      midnight(),
      midnight()
    ]);
  });

  it('are looked at again when a stored end has passed, or is not the right one, by the clock of that moment', async () => {
    await make([forEver('user', 'usr-hrs-anna', closing())]);
    assert.strictEqual(await ServiceAccess.keepHours(), 0, 'a new entry has its end');
    // The server was off, or the clock stood elsewhere.
    for (const wrong of ["NOW() - INTERVAL '3 days'", "'2041-01-01Z'", 'NULL']) {
      await pool.query(`UPDATE service_grants SET closes_at = ${wrong}`);
      const was = await version();
      assert.strictEqual(await ServiceAccess.keepHours(), 1, wrong);
      assert.strictEqual(await version(), was + 1);
      const [entry] = await grants();
      assert.deepStrictEqual([entry.outside_hours, entry.closes_at], [false, new Date(midnight())]);
    }
    await comes(shut());
    await ServiceAccess.keepHours();
    assert.deepStrictEqual([(await grants())[0].outside_hours, (await grants())[0].closes_at], [true, null]);
  });

  it('count for nothing in the policy tests, which judge an access whenever it holds', async () => {
    const id = await make([forEver('device', 'tv', shut())]);
    const test = (expect, more = {}) =>
      call('post', '/acl/tests', {
        source_ip: ADDRESS.tv,
        destination_ip: ADDRESS.nas,
        protocol: 'TCP',
        port: PORT,
        expect,
        ...more
      });
    const failed = (res) => [res.status, res.body.error];
    const REFUSED = [409, 'policy_tests_failed'];
    assert.deepStrictEqual(failed(await test('DROP')), REFUSED, 'it opens later');
    await ok(test('ACCEPT'));
    // At night: whoever changes something else is not kept from it, and what breaks the test is refused.
    const drop = { source_cidr: `${ADDRESS.pc}/32`, destination_cidr: `${ADDRESS.tv}/32`, action: 'DROP', priority: 9 };
    assert.strictEqual((await call('post', '/acl/rules', drop)).status, 201);
    await ok(call('post', '/services', { node_id: 'nas', name: 'Other', kind: 'web', port: 81 }));
    assert.deepStrictEqual((await AclPolicyGuard.runTests(ORG)).failures, []);
    const closes = { ...drop, source_cidr: `${ADDRESS.tv}/32`, destination_cidr: `${ADDRESS.nas}/32` };
    assert.deepStrictEqual(failed(await call('post', '/acl/rules', closes)), REFUSED);
    // Nobody but the tests sees it so.
    assert.deepStrictEqual(await getIn(), []);
    await pool.query('DELETE FROM acl_policy_tests');

    await ok(test('DROP', { source_ip: ADDRESS.phone }));
    const later = forEver('user', 'usr-hrs-anna', shut());
    assert.deepStrictEqual(failed(await call('post', `/services/${id}/access`, later)), REFUSED);
    await pool.query('DELETE FROM acl_policy_tests');

    const { service } = await ok(
      call('post', '/services', {
        node_id: 'nas',
        kind: 'network',
        lan_network: '192.168.7.0/24',
        name: 'Home',
        access: [later]
      })
    );
    const { rows } = await pool.query('SELECT mapped_network::text AS at FROM services WHERE id = $1', [service.id]);
    const home = { source_ip: ADDRESS.phone, destination_ip: rows[0].at.replace(/0\/24$/, '9'), port: 80 };
    assert.deepStrictEqual(failed(await test('DROP', home)), REFUSED);
    await ok(test('ACCEPT', home));
    await pool.query('DELETE FROM acl_policy_tests');
  });

  for (const [what, given, who] of [
    ['a person', () => ({ subject: 'user', id: 'usr-hrs-anna' }), ['phone']],
    ['a device', () => ({ subject: 'device', id: 'tv' }), ['tv']],
    ['everyone', () => ({ subject: 'everyone' }), ['pc', 'phone', 'tv']],
    [
      'a group',
      async () => {
        const members = [{ user_id: 'usr-hrs-anna' }, { node_id: 'tv' }];
        return { subject: 'group', id: (await ok(call('post', '/groups', { name: 'Friends', members }))).group.id };
      },
      ['phone', 'tv']
    ]
  ]) {
    it(`let in ${what} at the hours and nobody at others, also where everything else is open`, async () => {
      const subject = { ...(await given()), minutes: null };
      const id = await make([{ ...subject, ...shut() }]);
      assert.deepStrictEqual(await getIn(), [], 'a new entry begins closed');
      const [entry] = await listed();
      assert.deepStrictEqual(entry.hours, { ...shut().hours, time_zone: 'UTC' });
      assert.deepStrictEqual([entry.outside_hours, entry.devices, entry.devices_open], [true, who.length, 0]);

      await comes(OPEN);
      const was = await version();
      assert.deepStrictEqual(await getIn(), [], 'nobody reads a clock but the sweep');
      const before = JSON.stringify(await NetmapService.buildNetmap('nas'));
      assert.strictEqual(JSON.stringify(await NetmapService.buildNetmap('nas')), before, 'one version, one document');
      assert.strictEqual(await ServiceAccess.keepHours(), 1);
      assert.strictEqual(await version(), was + 1);
      assert.deepStrictEqual(await getIn(), who);
      assert.strictEqual((await listed())[0].devices_open, who.length);

      await comes(shut());
      assert.strictEqual(await ServiceAccess.keepHours(), 1);
      assert.strictEqual(await version(), was + 2);
      assert.deepStrictEqual(await getIn(), []);
      assert.strictEqual(await ServiceAccess.keepHours(), 0);
      assert.strictEqual(await version(), was + 2, 'nothing changed');

      const { access } = await ok(call('post', `/services/${id}/access`, { ...subject, ...OPEN }));
      assert.deepStrictEqual([access.hours, access.outside_hours], [{ ...OPEN.hours, time_zone: 'UTC' }, false]);
      assert.deepStrictEqual(await getIn(), who, 'a new entry begins open');
      await comes(shut());
      await ServiceAccess.keepHours();
      const always = (await ok(call('post', `/services/${id}/access`, subject))).access;
      assert.deepStrictEqual([always.hours, always.outside_hours], [null, false], 'given again without hours');
      assert.deepStrictEqual(await getIn(), who);
    });
  }

  it('move the version once when two servers look at the same moment', async () => {
    await make([forEver('user', 'usr-hrs-anna', OPEN), forEver('device', 'tv', OPEN)]);
    await comes(shut());
    const was = await version();
    // Both have seen the wrong state and wait for the rows.
    const holder = await pool.connect();
    let both;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM service_grants FOR UPDATE');
      both = Promise.all([ServiceAccess.keepHours(), ServiceAccess.keepHours()]);
      for (let waiting = 0; waiting < 2; ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { rows } = await pool.query(
          `SELECT COUNT(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'SELECT 1 FROM service_grants%FOR UPDATE'`
        );
        waiting = rows[0].n;
      }
    } finally {
      await holder.query('COMMIT');
      holder.release();
    }
    assert.deepStrictEqual((await both).sort(), [0, 2]);
    assert.strictEqual(await version(), was + 1);
    assert.deepStrictEqual(await getIn(), []);
  });

  it('are kept by the sweep of every server', async () => {
    await make([forEver('user', 'usr-hrs-anna', OPEN)]);
    await comes(shut());
    ServiceAccess.startSweeper(20);
    try {
      for (let i = 0; i < 100 && !(await grants())[0].outside_hours; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      ServiceAccess.stopSweeper();
    }
    assert.deepStrictEqual(await getIn(), []);
  });

  it('close a whole home network too', async () => {
    await make([forEver('user', 'usr-hrs-anna', shut()), forEver('device', 'tv', shut())], {
      kind: 'network',
      lan_network: '192.168.7.0/24',
      name: 'Home'
    });
    const clients = async () => {
      const [plan] = await WholeNetwork.planOf(ORG);
      const told = [];
      for (const id of ['pc', 'phone', 'tv']) {
        if ((await NetmapService.buildNetmap(id)).self.lan_access) told.push(id);
      }
      const carried = (await NetmapService.buildNetmap('nas')).self.lan_networks[0].clients.map((c) => c.node_id);
      assert.deepStrictEqual([plan.clients.all().map(([id]) => id), carried], [told, told]);
      return told;
    };
    assert.deepStrictEqual(await clients(), []);
    assert.deepStrictEqual([(await mine()).available, (await mine()).reason], [false, 'hours']);
    await comes(OPEN);
    await ServiceAccess.keepHours();
    assert.deepStrictEqual(await clients(), ['phone', 'tv']);
    await comes(shut());
    await ServiceAccess.keepHours();
    assert.deepStrictEqual(await clients(), []);
  });

  it('are told to the person, unless another way in has none', async () => {
    const id = await make([forEver('user', 'usr-hrs-anna', shut())]);
    const give = (entry) => ok(call('post', `/services/${id}/access`, entry));
    const said = async () => {
      const { granted, available, reason, hours } = await mine();
      return { granted, available, reason, hours };
    };
    const closed = { ...shut().hours, time_zone: 'UTC' };
    const always = { ...OPEN.hours, time_zone: 'UTC' };
    assert.deepStrictEqual(await said(), { granted: true, available: false, reason: 'hours', hours: closed });
    assert.strictEqual((await call('get', '/services/mine', undefined, 'bruno')).body.services.length, 0);
    const check = await ok(call('post', `/services/${id}/checks`, {}, 'anna'));
    assert.deepStrictEqual([check.allowed, check.reason], [false, 'hours']);

    await give(forEver('everyone', undefined, OPEN));
    assert.deepStrictEqual(await said(), { granted: true, available: true, reason: undefined, hours: always });
    await give(forEver('device', 'phone'));
    assert.deepStrictEqual(await said(), { granted: true, available: true, reason: undefined, hours: undefined });

    // A rule that keeps them out at every hour is not the hours.
    await AclEngine.createRule(
      { source_cidr: `${ADDRESS.phone}/32`, destination_cidr: '0.0.0.0/0', action: 'DROP', priority: 1 },
      { organizationId: ORG }
    );
    assert.deepStrictEqual(await said(), { granted: true, available: false, reason: undefined, hours: undefined });
    await pool.query("DELETE FROM service_grants WHERE subject <> 'user'");
    assert.deepStrictEqual(await said(), { granted: true, available: false, reason: undefined, hours: closed });
  });

  it('come with the approval of a request, and answer the others at every hour', async () => {
    const id = await make([], { requestable: true });
    const ask = (who) => ok(call('post', `/services/${id}/requests`, { minutes: 60 }, who));
    const { id: request } = await ask('anna');
    await ask('bruno');
    const approve = `/services/requests/${request}/approve`;
    assert.strictEqual((await call('post', approve, { hours: shut().hours })).body.code, 'invalid_hours');
    await ok(call('post', approve, shut()), 200);
    assert.deepStrictEqual(await getIn(), []);
    const [entry] = await listed();
    assert.ok(entry.outside_hours && entry.expires_at);

    const waiting = async () => (await pool.query("SELECT 1 FROM service_requests WHERE status = 'pending'")).rowCount;
    assert.strictEqual(await waiting(), 1);
    await ok(call('post', `/services/${id}/access`, forEver('everyone', undefined, shut())));
    assert.strictEqual(await waiting(), 0, 'whoever is let in tomorrow is not waiting');
  });

  it('leave the end of an access as it is', async () => {
    await make([{ subject: 'user', id: 'usr-hrs-anna', minutes: 60, ...shut() }]);
    await pool.query("UPDATE service_grants SET expires_at = NOW() - INTERVAL '1 second'");
    assert.strictEqual(await ServiceAccess.endExpired(), 1);
    assert.strictEqual((await grants()).length, 0);
    assert.deepStrictEqual(await getIn(), []);
  });

  it('tell the screen of a computer nobody who may not come now', async () => {
    await make([forEver('user', 'usr-hrs-anna', shut())], { kind: 'desktop', port: 7610 });
    const node = { id: 'nas', organization_id: ORG };
    assert.deepStrictEqual((await ServiceAccess.screenOf(node, [])).people, []);
    await comes(OPEN);
    await ServiceAccess.keepHours();
    assert.strictEqual((await ServiceAccess.screenOf(node, [])).people.length, 1);
  });

  it('name the group that lets somebody in at other hours when their own access is taken away', async () => {
    const members = [{ user_id: 'usr-hrs-anna' }];
    const { group } = await ok(call('post', '/groups', { name: 'Friends', members }));
    const id = await make([forEver('group', group.id, shut()), forEver('user', 'usr-hrs-anna')]);
    const own = (await grants()).find((g) => g.user_id);
    const { still_in: still } = await ok(call('delete', `/services/${id}/access/${own.id}`), 200);
    assert.deepStrictEqual(still, [{ id: group.id, name: 'Friends' }]);
  });

  it('are refused when they are none', async () => {
    const id = await make();
    const good = { days: [1], from: '09:00', to: '17:00' };
    for (const [hours, zone] of [
      [good, undefined],
      [good, 'Mars/Base'],
      [good, 'EST5'],
      [good, 'localtime'],
      [good, "UTC'; DROP TABLE x; --"],
      [good, 5],
      [{ ...good, days: [] }, ROME],
      [{ ...good, days: [0] }, ROME],
      [{ ...good, days: [8] }, ROME],
      [{ ...good, days: [1, 1] }, ROME],
      [{ ...good, days: ['1'] }, ROME],
      [{ ...good, days: 1 }, ROME],
      [{ ...good, from: '9:00' }, ROME],
      [{ ...good, from: '24:00' }, ROME],
      [{ ...good, to: '17:60' }, ROME],
      [{ ...good, to: undefined }, ROME],
      ['always', ROME],
      [[], ROME],
      [false, ROME]
    ]) {
      const entry = forEver('everyone', undefined, { hours, time_zone: zone });
      for (const [path, body] of [
        [`/services/${id}/access`, entry],
        ['/services', { node_id: 'nas', name: 'Other', port: 1, access: [entry] }]
      ]) {
        const res = await call('post', path, body);
        assert.deepStrictEqual([res.status, res.body.code], [400, 'invalid_hours'], JSON.stringify([hours, zone]));
      }
    }
    assert.strictEqual((await grants()).length, 0);
    const entry = forEver('everyone', undefined, { hours: { ...good, days: [5, 1] }, time_zone: ROME });
    const { access } = await ok(call('post', `/services/${id}/access`, entry));
    assert.deepStrictEqual(access.hours, { days: [1, 5], from: '09:00', to: '17:00', time_zone: ROME });
    await assert.rejects(pool.query('UPDATE service_grants SET time_zone = NULL'), { code: '23514' });
  });
});
