// Survival mode and the hidden groups (ADR 0097, 0098): what the stand-in closed, as the page and the log tell it to an
// administrator who has opened nothing, to one who has opened the group, and to one who has opened another.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { makePlatform } = require('./helpers/survival');
const { issueConsoleTestToken } = require('./helpers/consoleSession');
const { logAuditEvent, settleAuditWrites } = require('../utils/audit');
const AuditReader = require('../services/AuditReader');
const StandIn = require('../services/StandIn');

describe('what survival mode closed in a hidden group', () => {
  let p;
  let organization;
  const s = () => p.survival;
  const now = () => s().now();
  const number = 2;
  const taken = [];
  const words = (value) => JSON.stringify(value);

  const page = async (who) => (await p.call(who, 'get', '/stand-in')).body;
  /** What the log tells, without what tells nothing: ids of rows and times. */
  const log = async (who) => {
    await settleAuditWrites();
    const user = { id: who, sight: 'standard' };
    if (who !== 'boss')
      user.sight = (await p.one('SELECT hidden_place::text AS at FROM users WHERE id = $1', [who])).at;
    const found = await AuditReader.read(user, { where: "event_type LIKE 'STAND_IN_%'", order: 'id', limit: 1000 });
    return found.map((e) => ({ type: e.event_type, target: e.target_id, message: e.message, more: e.metadata_json }));
  };
  const closedIn = async (who) => (await log(who)).filter((e) => e.type === 'STAND_IN_CLOSED').map((e) => e.target);
  const add = async (kind, id, devices = []) => {
    taken.push({ n: taken.length + 1, kind, id, devices, at: now() });
    s().standIn.state.list = s().list(number, taken);
    await StandIn.tick();
    return p.one('SELECT * FROM stand_in_entries WHERE number = $1 AND n = $2', [number, taken.length]);
  };
  const lift = (who, entry) => p.call(who, 'post', `/stand-in/closed/${entry.id}/lift`);
  const group = (id) =>
    p.pool.query(
      `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) VALUES ($1::text, $2, $1::text, $1::text, TRUE)`,
      [id, organization]
    );
  const hidden = (id, owner, compartment = 'cmp-hid') => p.device(id, owner, { more: { compartment_id: compartment } });
  const knows = async (who, only) => {
    const { id, username, role, organization_id } = await p.one('SELECT * FROM users WHERE id = $1', [who]);
    p.as[who] = await issueConsoleTestToken({ id, username, role, organization_id, compartment_access: 'root' });
    await p.pool.query(
      `DELETE FROM hidden_openings o USING users u WHERE u.id = $1 AND o.place = u.hidden_place AND o.compartment_id <> $2`,
      [who, only]
    );
  };

  before(async () => {
    p = await makePlatform();
    await p.person('plain');
    await p.person('secret');
    await p.person('third', 'super-admin', 'owner');
    await p.signIn();
    organization = (await p.one("SELECT organization_id FROM users WHERE id = 'member'")).organization_id;
    await group('cmp-hid');
    await group('cmp-other');
    await knows('second', 'cmp-hid');
    await knows('third', 'cmp-other');
    await p.on();
    const grant = s().grant(number, 'people');
    Object.assign(s().judge.state, { phase: 'survival', commands: false, number, grant });
    Object.assign(s().standIn.state, { standing_in: true, number, grant, list: s().list(number, []) });
  });
  after(() => p.close());

  it('tells of two persons the same, whether one has a hidden device or not', async () => {
    const [open, shown] = [await p.device('plain-pc', 'plain'), await p.device('secret-pc', 'secret')];
    const away = await hidden('secret-phone', 'secret');
    await add('person', 'plain', [open.key]);
    await add('person', 'secret', [shown.key, away.key]);

    const rows = (await page('boss')).closed.map(({ id, closed_at, applied_at, ...row }) => row);
    const row = (who) => ({ number, kind: 'person', lifted_at: null, person: who, unknown: 0, devices: [`${who}-pc`] });
    assert.deepStrictEqual(rows, [row('secret'), row('plain')]);
    const told = (await log('boss')).filter((e) => e.type === 'STAND_IN_CLOSED');
    assert.deepStrictEqual(
      told.map((e) => e.target),
      ['plain', 'plain-pc', 'secret', 'secret-pc']
    );
    assert.deepStrictEqual(
      told.slice(2).map((e) => words(e).replaceAll('secret', 'plain')),
      told.slice(0, 2).map(words)
    );
    assert.deepStrictEqual((await closedIn('second')).slice(-1), ['secret-phone']);
    assert.deepStrictEqual((await page('second')).closed[0].devices, ['secret-pc', 'secret-phone']);
    assert.strictEqual(
      (await p.one("SELECT is_quarantined AS closed FROM nodes WHERE id = 'secret-phone'")).closed,
      true
    );
  });

  it('counts for nobody what is hidden from them', async () => {
    const [before, opened] = [await page('boss'), await page('second')];
    await hidden('one-more', 'member');
    const after = await page('boss');
    assert.deepStrictEqual(after.devices, before.devices);
    assert.strictEqual((await page('second')).devices.all, opened.devices.all + 1);
    assert.deepStrictEqual((await page('third')).devices, before.devices);
    assert.deepStrictEqual(after.list.read, { number, whole: true });
    for (const row of [...after.closed, ...after.held]) assert.ok(!('n' in row));
  });

  /** All that this person is told of it: the parts of the page that say something of devices, and the log. */
  const told = async (who) => {
    const { closed, held, devices, list } = await page(who);
    return { closed, held, devices, list, log: await log(who) };
  };

  for (const [what, id, prepare] of [
    ['closed alone', 'alone', () => {}],
    [
      'that an administrator had blocked before',
      'stolen',
      () => p.pool.query("UPDATE nodes SET is_quarantined = TRUE, quarantine_reason = 'lost' WHERE id = 'stolen'")
    ],
    ['that was removed meanwhile', 'gone', () => p.pool.query("DELETE FROM nodes WHERE id = 'gone'")]
  ]) {
    it(`leaves out a hidden device ${what}, on the page and in the log`, async () => {
      const device = await hidden(id, 'member');
      await prepare();
      const before = await told('boss');
      const entry = await add('device', device.key, [device.key]);
      assert.deepStrictEqual(await told('boss'), before);
      assert.ok(!words(await told('third')).includes(id));
      assert.ok(!words(await told('third')).includes(device.key));
      assert.strictEqual((await page('second')).closed[0].id, entry.id);
      assert.strictEqual((await closedIn('second')).at(-1), id);
      for (const who of ['boss', 'third']) {
        const res = await lift(who, entry);
        assert.deepStrictEqual([res.status, res.body.code], [404, 'no_such_entry']);
      }
      assert.strictEqual((await lift('second', entry)).status, 200);
      assert.deepStrictEqual(await told('boss'), before);
      assert.strictEqual((await log('second')).at(-1).target, id);
    });
  }

  it('leaves out a device that went into a hidden group later', async () => {
    const before = await told('boss');
    const device = await p.device('later', 'member');
    const entry = await add('device', device.key, [device.key]);
    assert.strictEqual((await page('boss')).closed.length, before.closed.length + 1);
    await p.pool.query("UPDATE nodes SET compartment_id = 'cmp-hid' WHERE id = 'later'");
    assert.deepStrictEqual(await told('boss'), before);
    assert.strictEqual((await lift('boss', entry)).status, 404);
  });

  it('leaves out what waits because of something hidden, and does not let it be decided', async () => {
    await p.person('maker', 'user', 'admin');
    await hidden('nas-hid', 'keeper');
    await p.device('nas-open', 'keeper');
    for (const where of ['hid', 'open']) {
      await p.pool.query(
        `INSERT INTO services (id, organization_id, node_id, name, port) VALUES ($1::text, $2, $3, $1::text, 445)`,
        [`files-${where}`, organization, `nas-${where}`]
      );
      await p.pool.query(
        `INSERT INTO service_grants (id, service_id, subject, user_id, created_by) VALUES ($1, $2, 'user', 'member', 'maker')`,
        [`grant-${where}`, `files-${where}`]
      );
      await logAuditEvent({
        eventType: 'SERVICE_UPDATED',
        organizationId: organization,
        actorUserId: 'maker',
        actorUsername: 'maker',
        targetId: `other-${where}`,
        targetType: 'service',
        message: 'changed',
        metadata: { node_id: `nas-${where}` }
      });
    }
    await logAuditEvent({ eventType: 'DURESS_ARMED', actorUserId: 'maker', targetId: 'maker', message: 'armed' });
    await settleAuditWrites();
    await add('person', 'maker');
    const names = async (who) =>
      (await page(who)).held
        .filter((h) => h.because_of === 'maker')
        .map((h) => `${h.kind} ${h.name}`)
        .sort();
    assert.deepStrictEqual(await names('boss'), ['access files-open', 'change SERVICE_UPDATED']);
    assert.deepStrictEqual(await names('third'), await names('boss'));
    assert.strictEqual((await names('second')).length, 4);

    const { id } = await p.one("SELECT id FROM stand_in_held WHERE target_id = 'grant-hid'");
    const answer = (who) => p.call(who, 'post', `/stand-in/held/${id}`, { decision: 'yes' });
    const before = await log('boss');
    assert.strictEqual((await answer('boss')).status, 404);
    const res = await answer('second');
    assert.strictEqual(res.status, 200, res.text);
    assert.deepStrictEqual(await log('boss'), before);
    assert.strictEqual((await log('second')).at(-1).type, 'STAND_IN_HELD_RETURNED');
  });

  it('leaves out what was changed from a hidden device that was closed alone', async () => {
    const from = { hid: await hidden('desk-hid', 'member'), open: await p.device('desk-open', 'member') };
    for (const [where, device] of Object.entries(from)) {
      await logAuditEvent({
        eventType: 'SERVICE_UPDATED',
        organizationId: organization,
        actorUserId: 'member',
        actorUsername: 'member',
        targetId: `from-${where}`,
        targetType: 'service',
        message: 'changed',
        ipAddress: device.overlay
      });
    }
    await settleAuditWrites();
    const waits = async (who) => (await page(who)).held.length;
    const [boss, second] = [await waits('boss'), await waits('second')];
    await add('device', from.hid.key, [from.hid.key]);
    assert.deepStrictEqual(
      [await waits('boss'), await waits('third'), await waits('second')],
      [boss, boss, second + 1]
    );
    const about = "SELECT h.id FROM stand_in_held h WHERE before ->> 'about' = 'from-hid'";
    const { id } = await p.one(about);
    const answer = (who) => p.call(who, 'post', `/stand-in/held/${id}`, { decision: 'leave' });
    assert.strictEqual((await answer('boss')).status, 404);
    const before = await log('boss');
    assert.strictEqual((await answer('second')).status, 200);
    assert.deepStrictEqual(await log('boss'), before);
    await add('device', from.open.key, [from.open.key]);
    assert.deepStrictEqual([await waits('boss'), await waits('third')], [boss + 1, boss + 1]);
  });

  it('lifts a person with their hidden devices, and tells it of the open ones', async () => {
    const entry = await p.one("SELECT id FROM stand_in_entries WHERE subject = 'secret'");
    assert.strictEqual((await lift('boss', entry)).status, 200);
    const lifted = async (who) => (await log(who)).filter((e) => e.type === 'STAND_IN_LIFTED').map((e) => e.target);
    assert.deepStrictEqual(await lifted('boss'), ['secret', 'secret-pc']);
    assert.ok((await lifted('second')).includes('secret-phone'));
    const phone = await p.one("SELECT quarantine_reason AS why, admission_hold FROM nodes WHERE id = 'secret-phone'");
    assert.deepStrictEqual(
      phone,
      { why: 'admission:pending_approval', admission_hold: 'pending_approval' },
      'like the open one'
    );
  });
});
