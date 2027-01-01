// What the stand-in closed while this server was dark (ADR 0097): it is applied here once, lifted by a person alone, and what
// somebody who was blocked made here meanwhile waits for a yes.
const { describe, it, before, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { makePlatform } = require('./helpers/survival');
const { nodeKey, register } = require('./helpers/nodeEnrolment');
const { settleAuditWrites } = require('../utils/audit');
const { validators, initContractSchemas, ajv } = require('../middleware/contractValidator');
const Calls = require('../services/StandInCalls');
const Envelope = require('../services/StandInEnvelope');
const NetmapService = require('../services/NetmapService');
const StandIn = require('../services/StandIn');

describe('the list of the stand-in', () => {
  let p;
  const s = () => p.survival;
  const now = () => s().now();
  let number = 1;

  /** A new takeover, of which the stand-in shows this list. */
  const takeover = (entries, { kind = 'people', over, same = false } = {}) => {
    if (!same) number += 1;
    const grant = s().grant(number, kind);
    Object.assign(s().judge.state, { phase: 'survival', commands: false, number, grant });
    Object.assign(s().standIn.state, { standing_in: true, number, grant, list: s().list(number, entries, over) });
  };
  const again = (entries, over) => takeover(entries, { same: true, over });
  const device = (n, node, more = []) => ({ n, kind: 'device', id: node.key, devices: [node.key, ...more], at: now() });
  const person = (n, id, devices = []) => ({ n, kind: 'person', id, devices: devices.map((d) => d.key), at: now() });
  const node = (id) => p.one('SELECT * FROM nodes WHERE id = $1', [id]);
  const blocked = async (id) => (await node(id)).is_quarantined;
  const statusOf = async (id) => (await p.one('SELECT status FROM users WHERE id = $1', [id])).status;
  const lift = async (n, which = number, who = 'boss') => {
    const entry = await p.one('SELECT id FROM stand_in_entries WHERE number = $1 AND n = $2', [which, n]);
    return p.call(who, 'post', `/stand-in/closed/${entry?.id ?? crypto.randomUUID()}/lift`);
  };
  const page = async () => (await p.call('boss', 'get', '/stand-in')).body;
  const answer = (id, decision) => p.call('boss', 'post', `/stand-in/held/${id}`, { decision });
  const lastRead = () => s().judge.asked.at(-1).read;

  before(async () => {
    if (validators.size === 0) initContractSchemas();
    p = await makePlatform();
  });
  beforeEach(async () => {
    number = 1;
    await p.on();
    // Nothing of the tests before this one counts as made meanwhile.
    await settleAuditWrites();
  });
  after(() => p.close());

  it('counts an empty list only for a number that the judge gave', async () => {
    const before = await p.row();
    const invented = (n) =>
      Object.assign(s().standIn.state, { number: n, list: s().list(n, []), grant: null, stopped: true });
    for (const n of [2 ** 45, 9]) {
      invented(n);
      await StandIn.tick();
      const row = await p.row();
      assert.deepStrictEqual(
        [row.read_number, row.read_up_to, row.read_whole, row.list_trouble],
        [before.read_number, before.read_up_to, before.read_whole, 'without_grant']
      );
      assert.strictEqual(lastRead(), null);
    }
    takeover([]);
    invented(2 ** 45);
    await StandIn.tick();
    assert.strictEqual((await page()).additions_wait, true, 'in a real survival its list is still missing');
    s().standIn.state.stopped = false;
    takeover([], { same: true });
    await StandIn.tick();
    assert.deepStrictEqual(lastRead(), { number, up_to: 0 });
    assert.strictEqual((await p.row()).list_trouble, null);
    assert.strictEqual((await page()).additions_wait, false);
  });

  it('closes a device once, and says how far it was read', async () => {
    const [phone, tablet] = [await p.device('phone-1', 'member'), await p.device('tablet-1', 'member')];
    takeover([device(1, phone)]);
    await StandIn.tick();
    const row = await node('phone-1');
    assert.deepStrictEqual([row.is_quarantined, row.quarantine_reason], [true, 'closed in survival mode']);
    assert.strictEqual(await blocked('tablet-1'), false);
    assert.deepStrictEqual(lastRead(), { number: 2, up_to: 1 });
    await StandIn.tick();
    await StandIn.tick();
    assert.strictEqual((await p.pool.query('SELECT 1 FROM stand_in_entries')).rowCount, 1);
    assert.strictEqual((await p.events('STAND_IN_CLOSED')).length, 1);

    again([device(1, phone), device(2, tablet)]);
    await StandIn.tick();
    assert.strictEqual(await blocked('tablet-1'), true);
    const keys = await p.pool.query("SELECT 1 FROM revoked_keys WHERE node_id = 'tablet-1'");
    assert.strictEqual(keys.rowCount, 1);
    assert.deepStrictEqual(lastRead(), { number: 2, up_to: 2 });
    assert.deepStrictEqual(
      (await page()).closed.map((c) => c.devices),
      [['tablet-1'], ['phone-1']]
    );
  });

  it('keeps a device closed also when what comes later says less', async () => {
    const phone = await p.device('phone-2', 'member');
    takeover([device(1, phone)]);
    await StandIn.tick();
    again([]);
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-2'), true);
    s().judge.state = { ...s().judge.state, phase: 'home', commands: true, number: 3, grant: s().grant(3, 'home') };
    s().standIn.state = { standing_in: false, number: 3, list: null, stopped: true, grant: null };
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-2'), true);
  });

  it('reads nothing that the stand-in did not sign, or that is changed', async () => {
    const phone = await p.device('phone-3', 'member');
    const other = Envelope.newPair();
    takeover([]);
    const list = { number, last: 1, entries: [device(1, phone)], complete: true };
    s().standIn.state.list = Envelope.sign('list', list, other.privateKey);
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-3'), false);
    assert.strictEqual((await p.row()).stand_in_trouble, 'answers_wrong');
    assert.strictEqual(lastRead(), null);
  });

  it('closes nothing without the word of the judge that somebody asked for it', async () => {
    const phone = await p.device('phone-4', 'member');
    takeover([device(1, phone)], { kind: 'network' });
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-4'), false);
    assert.strictEqual(lastRead(), null, 'command does not come back by itself');
    assert.deepStrictEqual((await page()).list.trouble, 'without_grant');
    // A grant that the stand-in made itself.
    const { publicKey, privateKey } = s().keys.standIn;
    const own = { number, kind: 'people', server_key: publicKey, issued_at: now(), not_after: now() + 3600 };
    s().standIn.state.grant = Envelope.sign('grant', own, privateKey);
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-4'), false);
    s().judge.state.grant = s().grant(number, 'people');
    s().standIn.state.grant = null;
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-4'), true);
    assert.deepStrictEqual(lastRead(), { number, up_to: 1 });
  });

  it('takes no word of the judge that is for another stand-in', async () => {
    const phone = await p.device('phone-other', 'member');
    takeover([device(1, phone)]);
    const before = await p.row();
    const elsewhere = s().grant(number, 'people', { server_key: Envelope.newPair().publicKey });
    s().judge.state.grant = elsewhere;
    s().standIn.state.grant = elsewhere;
    await StandIn.tick();
    const { people_number: people, running_number: running, running_until: until } = await p.row();
    assert.deepStrictEqual(
      [people, running, until],
      [before.people_number, before.running_number, before.running_until]
    );
    assert.strictEqual(await blocked('phone-other'), false);
    s().judge.state.grant = s().standIn.state.grant = s().grant(number, 'people');
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-other'), true);
  });

  it('holds a device that comes by itself with the token of the fleet until the list is read', async () => {
    const enrol = async () => {
      const token = process.env.SOVEREIGN_REGISTRATION_TOKEN;
      const key = nodeKey();
      await register(p.app, { public_key_hex: key, role: 'CLIENT_ORIGIN' }, { token });
      const found = await p.pool.query('SELECT admission_hold FROM nodes ORDER BY created_at DESC LIMIT 1');
      return found.rows[0].admission_hold;
    };
    takeover([], { over: { complete: false } });
    await StandIn.tick();
    assert.strictEqual((await page()).additions_wait, true);
    assert.strictEqual(await enrol(), 'pending_approval');
    again([]);
    await StandIn.tick();
    assert.strictEqual(await enrol(), null);
  });

  it('waits for that word when the list is faster than the judge', async () => {
    const phone = await p.device('phone-9', 'member');
    takeover([device(1, phone)]);
    s().standIn.state.grant = null;
    s().judge.slow = 150;
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-9'), true);
    assert.deepStrictEqual(lastRead(), { number, up_to: 1 });
  });

  for (const [what, make, trouble, closed] of [
    [
      'has an entry that this version does not know',
      (a, b) => [[device(1, a), { n: 2, kind: 'network', id: 'x', at: 1 }, device(3, b)]],
      'unknown_kind',
      [true, false]
    ],
    ['is cut short', (a, b) => [[device(1, a), device(2, b)], { last: 3 }], 'cut_short', [true, true]],
    ['has a gap', (a, b) => [[device(1, a), device(3, b)], { last: 3 }], 'cut_short', [true, false]],
    ['is not complete', (a) => [[device(1, a)], { complete: false }], 'cut_short', [true, false]]
  ]) {
    it(`closes what it can of a list that ${what}, and does not take command back`, async () => {
      const id = crypto.randomUUID().slice(0, 8);
      const [a, b] = [await p.device(`a-${id}`, 'member'), await p.device(`b-${id}`, 'member')];
      const [entries, over] = make(a, b);
      takeover(entries, { over });
      await StandIn.tick();
      assert.deepStrictEqual([await blocked(a.id), await blocked(b.id)], closed);
      assert.strictEqual(lastRead(), null);
      const shown = await page();
      assert.deepStrictEqual([shown.list.missing, shown.list.trouble, shown.additions_wait], [true, trouble, true]);
      // The rest of it comes.
      again([device(1, a), device(2, b)]);
      await StandIn.tick();
      assert.deepStrictEqual([await blocked(a.id), await blocked(b.id)], [true, true]);
      assert.deepStrictEqual(lastRead(), { number, up_to: 2 });
    });
  }

  it('knows a device by a key it had before, and keeps out one that it does not know', async () => {
    const phone = await p.device('phone-5', 'member');
    const before = crypto.randomBytes(32).toString('hex');
    await p.pool.query('INSERT INTO node_key_history (node_id, public_key_hex) VALUES ($1, $2)', [phone.id, before]);
    const stranger = nodeKey();
    takeover([
      { n: 1, kind: 'device', id: before, devices: [], at: now() },
      { n: 2, kind: 'device', id: stranger, devices: [], at: now() }
    ]);
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-5'), true);
    const enrol = () =>
      register(
        p.app,
        { public_key_hex: stranger, role: 'CLIENT_ORIGIN' },
        { token: process.env.SOVEREIGN_REGISTRATION_TOKEN }
      );
    assert.notStrictEqual((await enrol()).status, 200);
    assert.strictEqual((await lift(2)).status, 200);
    assert.strictEqual((await enrol()).status, 200);
  });

  it('lifts by number: what was blocked again after a lift stays blocked', async () => {
    const phone = await p.device('phone-6', 'member');
    takeover([device(1, phone), device(2, phone)]);
    await StandIn.tick();
    assert.strictEqual((await lift(1)).status, 200);
    assert.strictEqual(await blocked('phone-6'), true);
    assert.strictEqual((await lift(1)).status, 409);
    assert.strictEqual((await lift(9)).status, 404);
    assert.strictEqual((await lift(2, number, 'member')).status, 403);
    assert.strictEqual((await lift(2)).status, 200);
    assert.strictEqual(await blocked('phone-6'), false);
    // The same list once more does not close it again.
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-6'), false);
    again([device(1, phone), device(2, phone), device(3, phone)]);
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-6'), true, 'a new entry does');
    assert.strictEqual((await p.events('STAND_IN_LIFTED')).length >= 2, true);
  });

  it('does not lift what an administrator blocked here', async () => {
    const phone = await p.device('phone-7', 'member');
    await p.pool.query("UPDATE nodes SET is_quarantined = TRUE, quarantine_reason = 'stolen' WHERE id = $1", [
      phone.id
    ]);
    takeover([device(1, phone)]);
    await StandIn.tick();
    assert.strictEqual((await lift(1)).status, 200);
    const row = await node('phone-7');
    assert.deepStrictEqual([row.is_quarantined, row.quarantine_reason], [true, 'stolen']);
  });

  it('tells the devices how far it was read and what was lifted', async () => {
    const [phone, nas] = [await p.device('phone-8', 'member'), await p.device('nas-8', 'keeper')];
    takeover([device(1, phone), device(2, phone)]);
    const before = (await NetmapService.buildNetmap(nas.id)).version;
    await StandIn.tick();
    await lift(1);
    const map = await NetmapService.buildNetmap(nas.id);
    assert.ok(map.version > before);
    assert.deepStrictEqual([map.stand_in.read, map.stand_in.lifted], [{ number, up_to: 2 }, [{ number, n: 1 }]]);
    const validate = validators.get('NetmapResponse');
    assert.ok(validate(map), ajv.errorsText(validate.errors));
    // It stays named after a later list, because the devices still keep it.
    const earlier = number;
    takeover([device(1, phone)]);
    await StandIn.tick();
    const later = (await NetmapService.buildNetmap(nas.id)).stand_in;
    assert.deepStrictEqual([later.read, later.lifted], [{ number, up_to: 1 }, [{ number: earlier, n: 1 }]]);
  });

  it('reads a list from before the last one when the judge misses it, and tells it once', async () => {
    const [first, second] = [await p.device('phone-10', 'member'), await p.device('phone-11', 'member')];
    takeover([device(1, first)]);
    const early = number;
    const grantOf = s().grant(early, 'people');
    const answer = { standing_in: false, number: early, list: s().list(early, [device(1, first)]), stopped: true };
    takeover([device(1, second)]);
    s().judge.state.unread = early;
    s().judge.onAsk = ({ read }) => {
      if (read?.number === early && read.stopped) s().judge.state.unread = null;
    };
    try {
      // Without the word of the judge for that number nothing of it counts.
      s().standIn.earlier[early] = { ...answer, grant: null };
      await StandIn.tick();
      assert.deepStrictEqual([await blocked('phone-10'), await blocked('phone-11')], [false, true]);
      assert.strictEqual(s().judge.state.unread, early);
      s().standIn.earlier[early] = { ...answer, grant: grantOf };
      await StandIn.tick();
      assert.strictEqual(await blocked('phone-10'), true);
      assert.strictEqual(s().judge.state.unread, null);
      const row = await p.row();
      assert.deepStrictEqual([Number(row.read_number), Number(row.read_up_to)], [number, 1]);
      const asked = s().standIn.asked.length;
      await StandIn.tick();
      assert.ok(
        s()
          .standIn.asked.slice(asked)
          .every((r) => r.number === undefined)
      );
      assert.deepStrictEqual(lastRead(), { number, up_to: 1 });
    } finally {
      s().judge.onAsk = null;
    }
  });

  describe('of a survival that is not read when the next one is over (the rules of the real judge)', () => {
    const { sendBox } = require('../services/StandInCalls');
    const MINUTE = 60;
    let step;
    let state;
    let at;
    let ids;
    let phone;
    const random = () => `id-${++ids}`;
    /** The judge as it runs elsewhere, with a clock of its own, in place of the one of these tests. */
    const event = (what) => {
      const result = step(state, what, at, random);
      state = result.state;
      return result.answer;
    };
    const asked = (from, request) => {
      const answer = event({ type: 'request', home_key: s().homeKey(), url: 'https://judge.test/t', from, ...request });
      assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    const press = (act) => {
      const data = state.buttons.find((button) => button.act === act)?.id;
      assert.ok(data, `${act} can be chosen in ${state.phase}`);
      const message = { chat: { id: p.CHAT, type: 'private' } };
      event({ type: 'telegram', update: { callback_query: { id: 'q', data, from: { id: p.CHAT }, message } } });
    };
    const watch = (last, stopped = null) => {
      const standIn = { box_number: 2 ** 32, box_at: at, heard_home_at: 0, ready: true, last, stopped };
      return asked('standin', { event: 'watch', counter: at * 1000 + ++ids, ...standIn });
    };
    const minutes = (count, last) => {
      for (let i = 0; i < count; i += 1) {
        at += MINUTE;
        watch(last);
        event({ type: 'alarm' });
      }
    };
    /** Home is dark and somebody lets the stand-in take over. Answers the number. */
    const dark = (kind) => {
      minutes(6, 0);
      press('now');
      if (kind === 'people') press('people');
      minutes(1, 0);
      assert.strictEqual(state.phase, 'survival');
      const entries = kind === 'people' ? [device(1, phone)] : [];
      const list = { standing_in: true, number: state.number, grant: s().grant(state.number, kind) };
      s().standIn.state = { ...list, list: s().list(state.number, entries), stopped: false };
      minutes(1, entries.length);
      return state.number;
    };
    /** Home is there again and reads every minute, until command is back. */
    const back = async () => {
      for (let i = 0; i < 90 && state.phase !== 'home'; i += 1) {
        at += MINUTE;
        await StandIn.tick();
        const over = state.phase === 'closing';
        if (over) Object.assign(s().standIn.state, { standing_in: false, stopped: true });
        watch(0, over ? state.number : null);
        event({ type: 'alarm' });
      }
      assert.strictEqual(state.phase, 'home');
      at += MINUTE;
      await StandIn.tick();
    };
    /** As the stand-in does it (unread in cmd/neronet-standin): what is below the number of the box is forgotten. */
    const forgotten = (earlier) => s().standIn.boxes.some((box) => box.survival_number > earlier);

    /**
     * A survival in which the phone was blocked, and that was ended while home was away. Then home is there for a moment, asks
     * for the list and gets nothing of use. Answers its number.
     */
    const firstOne = async ({ said = true } = {}) => {
      const first = dark('people');
      press('stop');
      if (said) watch(1, first);
      else at += 2 * 60 * MINUTE;
      event({ type: 'alarm' });
      assert.deepStrictEqual([state.phase, state.unread.map((one) => one.number)], ['home', [first]]);
      const { list } = s().standIn.state;
      const answer = { standing_in: false, number: first, list, stopped: true, grant: s().grant(first, 'people') };
      s().standIn.earlier[first] = { ...answer, list: null };
      Object.assign(s().standIn.state, { ...answer, list: null });
      await StandIn.tick();
      return { first, readable: () => Object.assign(s().standIn.earlier, { [first]: answer }) };
    };

    before(async () => {
      ({ step } = await import('../../../judge/src/rules.js'));
    });
    beforeEach(async () => {
      phone = await p.device(`lost-${crypto.randomUUID().slice(0, 8)}`, 'member');
      [state, at, ids] = [null, now(), 0];
      const { challenge } = asked('home', { event: 'hello', counter: 1, number: 1, read: null });
      asked('home', { event: 'setup', counter: 2, number: 1, challenge, settings: s().judge.settings });
      s().standIn.boxes.length = 0;
      s().judge.onAsk = (request) => {
        const answer = asked('home', { ...request, counter: at * 1000 + ++ids });
        s().judge.state = {
          ...answer,
          grant: answer.grant && Envelope.sign('grant', answer.grant, s().keys.judge.privateKey)
        };
      };
    });
    afterEach(() => {
      s().judge.onAsk = null;
    });

    for (const said of [true, false]) {
      it(`keeps its blocks at the stand-in until they are read, ${said ? 'also' : 'and when it never said that it was over'}`, async () => {
        const { first, readable } = await firstOne({ said });
        dark('network');
        await back();
        assert.strictEqual(await blocked(phone.id), false);
        assert.strictEqual(state.unread[0].number, first);
        assert.strictEqual(await sendBox(), true);
        assert.strictEqual(forgotten(first), false, 'the phone would be let in when home is dark again');
        readable();
        watch(0, first);
        await StandIn.tick();
        await StandIn.tick();
        assert.strictEqual(await blocked(phone.id), true);
        assert.deepStrictEqual(state.unread, []);
        assert.strictEqual(await sendBox(), true);
        assert.strictEqual(s().standIn.boxes.at(-1).survival_number, state.number);
      });
    }

    /** Everything the judge had is gone. Home sets it up again by itself. */
    const judgeForgets = async () => {
      state = null;
      at += MINUTE;
      await Calls.hello();
      assert.strictEqual(state.phase, 'lost');
      s().judge.challenge = crypto.randomBytes(16).toString('hex');
      state.challenge.value = s().judge.challenge;
      await StandIn.tick();
      assert.deepStrictEqual([state.phase, state.unread], ['home', []]);
    };

    for (const restarted of [false, true]) {
      it(`keeps them also when the judge has forgotten everything${restarted ? ' and this server starts again' : ''}`, async () => {
        const { first, readable } = await firstOne();
        dark('network');
        await back();
        await judgeForgets();
        if (restarted) Calls.setFetch(s().fetch);
        await StandIn.tick();
        assert.strictEqual(await sendBox(), true);
        dark('network');
        await back();
        assert.strictEqual(await sendBox(), true);
        assert.strictEqual(forgotten(first), false, 'the phone would be let in when home is dark again');
        assert.strictEqual(await blocked(phone.id), false);
        readable();
        await StandIn.tick();
        assert.strictEqual(await blocked(phone.id), true);
        assert.strictEqual((await p.row()).unread_number, null);
        assert.strictEqual(await sendBox(), true);
        assert.strictEqual(s().standIn.boxes.at(-1).survival_number, state.number);
      });
    }

    it('sends no box after a start until the judge has said what is not read', async () => {
      const { first } = await firstOne({ said: false });
      dark('network');
      await back();
      // A start: nothing is left of what was only in memory.
      Calls.setFetch(s().fetch);
      s().standIn.boxes.length = 0;
      s().judge.silent = true;
      await StandIn.tick();
      assert.strictEqual(await sendBox(), false);
      assert.strictEqual(s().standIn.boxes.length, 0);
      s().judge.silent = false;
      // Home is dark and back once more, and hears of it while the stand-in still commands.
      dark('network');
      await StandIn.tick();
      assert.notStrictEqual(state.phase, 'home');
      assert.strictEqual(await sendBox(), true);
      assert.strictEqual(forgotten(first), false);
      // Silent again, this server goes by what it heard last.
      s().judge.silent = true;
      assert.strictEqual(await sendBox(), true);
      assert.strictEqual(forgotten(first), false);
    });
  });

  it('remembers by itself the first list that is missing, and only its own reading ends that', async () => {
    const missing = async () => Number((await p.row()).unread_number) || null;
    const [one, two] = [await p.device('first-missing', 'member'), await p.device('second-missing', 'member')];
    takeover([device(1, one)], { over: { complete: false } });
    const first = number;
    await StandIn.tick();
    assert.strictEqual(await missing(), first);
    takeover([device(1, two)], { over: { complete: false } });
    const second = number;
    await StandIn.tick();
    takeover([]);
    await StandIn.tick();
    assert.strictEqual(await missing(), first);
    // The judge names none, or a later one.
    for (const oldest of [null, second]) {
      s().judge.state.oldest_unread = oldest;
      await Calls.hello();
      assert.strictEqual(await missing(), first);
    }
    const whole = (which, entries, more) => ({
      standing_in: true,
      number: which,
      grant: s().grant(which, 'people'),
      list: s().list(which, entries),
      stopped: false,
      ...more
    });
    s().standIn.earlier[first] = whole(first, [device(1, one)]);
    await StandIn.tick();
    assert.strictEqual(await missing(), first, 'more may come into it');
    s().standIn.earlier[first] = whole(first, [device(1, one)], { numbers: [first, second, number] });
    await StandIn.tick();
    assert.strictEqual(await missing(), second, 'the stand-in holds another one');
    s().standIn.earlier[second] = whole(second, [device(1, two)], { stopped: true });
    s().judge.state.oldest_unread = null;
    await StandIn.tick();
    assert.strictEqual(await missing(), number, 'the last one is read and goes on');
    s().standIn.state.stopped = true;
    await StandIn.tick();
    assert.strictEqual(await missing(), null);
    assert.ok(
      !s().judge.asked.some((request) => [first, second].includes(request.read?.number) && request.read.stopped)
    );
  });

  it('forgets a missing list with the stand-in that holds it, not with the judge', async () => {
    const turnOn = async (more) => {
      const res = await p.call('boss', 'put', '/stand-in', { ...p.settings(), ...more, ...p.own() });
      assert.strictEqual(res.status, 200, res.text);
      return Number((await p.row()).unread_number) || null;
    };
    await p.pool.query('UPDATE stand_in SET unread_number = 5');
    assert.strictEqual(await turnOn({ judge_key: Envelope.newPair().publicKey }), 5);
    assert.strictEqual(await turnOn({ stand_in_key: Envelope.newPair().publicKey }), null);
  });

  it('says that a list has ended, and in the box which survival is over', async () => {
    const { sendBox } = require('../services/StandInCalls');
    const over = async () => {
      assert.strictEqual(await sendBox(), true);
      return s().standIn.boxes.at(-1).survival_number;
    };
    const phone = await p.device('phone-12', 'member');
    takeover([device(1, phone)], { over: { complete: false } });
    s().judge.state = { ...s().judge.state, phase: 'home', commands: true, number: number + 1, unread: number };
    s().judge.state.grant = s().grant(number + 1, 'home');
    await StandIn.tick();
    assert.strictEqual(await over(), number, 'its list was not read to the end');
    again([device(1, phone)]);
    s().standIn.state.stopped = true;
    s().judge.state = { ...s().judge.state, phase: 'home', commands: true, number: number + 1, unread: null };
    s().judge.state.grant = s().grant(number + 1, 'home');
    await StandIn.tick();
    assert.deepStrictEqual(lastRead(), { number, up_to: 1, stopped: true });
    assert.strictEqual(await over(), number + 1);
  });

  it('takes a list that was read for over only once the stand-in says that it stands in no more', async () => {
    const { sendBox } = require('../services/StandInCalls');
    const phone = await p.device('phone-13', 'member');
    takeover([]);
    await StandIn.tick();
    // The judge lost everything and was set up again: command is here, and the stand-in has not heard of it.
    s().judge.state = { phase: 'home', commands: true, number: number + 1, grant: s().grant(number + 1, 'home') };
    await StandIn.tick();
    await StandIn.tick();
    assert.strictEqual(await sendBox(), true);
    assert.strictEqual(s().standIn.boxes.at(-1).survival_number, number, 'more may be closed there');
    again([device(1, phone)]);
    s().judge.state = { phase: 'home', commands: true, number: number + 1, grant: s().grant(number + 1, 'home') };
    s().standIn.state.standing_in = false;
    await StandIn.tick();
    assert.strictEqual(await blocked('phone-13'), true);
    assert.strictEqual(await sendBox(), true);
    assert.strictEqual(s().standIn.boxes.at(-1).survival_number, number + 1);
  });

  it('goes on to a survival that the stand-in does not name yet, also when the judge has forgotten it', async () => {
    const phone = await p.device('phone-14', 'member');
    takeover([device(1, phone)], { over: { complete: false } });
    const first = number;
    await StandIn.tick();
    again([device(1, phone)]);
    Object.assign(s().standIn.state, { standing_in: false, stopped: true });
    Object.assign(s().judge.state, { number: first + 1, grant: s().grant(first + 1, 'network'), oldest_unread: null });
    await StandIn.tick();
    await StandIn.tick();
    assert.strictEqual(Number((await p.row()).unread_number), first + 1);
  });

  for (const read of [false, true]) {
    it(`says that a list from before the judge was changed stays closed there, ${read ? 'but not of one that it had read' : 'and how it ends'}`, async () => {
      const { sendBox } = require('../services/StandInCalls');
      takeover([device(1, await p.device(`old-judge-${read}`, 'member'))], { over: { complete: read } });
      const first = number;
      await StandIn.tick();
      Object.assign(s().standIn.state, { standing_in: false, stopped: read });
      s().judge.state = { phase: 'home', commands: true, number: first + 1, grant: s().grant(first + 1, 'home') };
      await StandIn.tick();
      assert.strictEqual(Number((await p.row()).unread_number) || null, read ? null : first);
      // Another judge from here on. What the stand-in shows is still signed by the one before.
      Object.assign(s().keys.judge, Envelope.newPair());
      s().judge.state = { phase: 'home', commands: true, number: first + 2, grant: s().grant(first + 2, 'home') };
      const res = await p.call('boss', 'put', '/stand-in', { ...p.settings(), ...p.own() });
      assert.strictEqual(res.status, 200, res.text);
      await StandIn.tick();
      const shown = await page();
      assert.deepStrictEqual([shown.stand_in.trouble, shown.list.trouble], [null, read ? null : 'other_judge']);
      assert.strictEqual(Number((await p.row()).read_number), first, 'the devices go on hearing what was read');
      assert.strictEqual(await sendBox(), true);
      assert.strictEqual(s().standIn.boxes.at(-1).survival_number, read ? first + 2 : first);
    });
  }

  it('says so too of a survival that it never heard of, because the judge had lost everything', async () => {
    const { sendBox } = require('../services/StandInCalls');
    const phone = await p.device('unheard-of', 'member');
    Object.assign(s().standIn, { silent: true });
    takeover([device(1, phone)], { over: { complete: false } });
    const first = number;
    Object.assign(s().keys.judge, Envelope.newPair());
    s().judge.state = { phase: 'home', commands: true, number: first + 1, grant: s().grant(first + 1, 'home') };
    const res = await p.call('boss', 'put', '/stand-in', { ...p.settings(), ...p.own() });
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual((await p.row()).unread_number, null);
    s().standIn.silent = false;
    await StandIn.tick();
    assert.deepStrictEqual([(await page()).list.trouble, (await page()).list.left], ['other_judge', ['unheard-of']]);
    await p.pool.query('UPDATE nodes SET is_quarantined = TRUE WHERE id = $1', [phone.id]);
    assert.deepStrictEqual((await page()).list.left, [], 'blocked here by now');
    await p.pool.query('UPDATE nodes SET is_quarantined = FALSE WHERE id = $1', [phone.id]);
    assert.strictEqual(await sendBox(), true);
    assert.strictEqual(s().standIn.boxes.at(-1).survival_number, first, 'the stand-in keeps it closed');
    assert.strictEqual(await blocked(phone.id), false, 'nothing here can say that somebody asked for it');
    const told = async () => (await NetmapService.buildNetmap(phone.id)).stand_in;
    assert.strictEqual((await told()).retired, undefined);

    // The way out: a new stand-in. Whatever the former one alone closed is over.
    const former = s().keys.standIn;
    const use = async (keys) => {
      s().keys.standIn = keys;
      Object.assign(s().standIn.state, { number: 0, list: null, grant: null, standing_in: false, numbers: [] });
      number += 1;
      s().judge.state = { phase: 'home', commands: true, number, grant: s().grant(number, 'home') };
      const answer = await p.call('boss', 'put', '/stand-in', { ...p.settings(), ...p.own() });
      assert.strictEqual(answer.status, 200, answer.text);
      await StandIn.tick();
    };
    await use(Envelope.newPair());
    assert.strictEqual((await p.row()).unread_number, null);
    assert.deepStrictEqual([(await told()).retired, (await told()).read], [[former.publicKey], null]);
    assert.ok(validators.get('NetmapResponse')(await NetmapService.buildNetmap(phone.id)));
    assert.strictEqual((await page()).list.trouble, null);
    const second = s().keys.standIn;
    await use(former);
    assert.deepStrictEqual((await told()).retired, [second.publicKey], 'not the one in use');
    await use(second);
    assert.deepStrictEqual((await told()).retired, [former.publicKey]);
  });

  it('blocks a person with their session and their devices', async () => {
    await p.person('leaver');
    await p.signIn();
    const [phone, forgotten] = [await p.device('leaver-phone', 'leaver'), await p.device('leaver-pc', 'leaver')];
    assert.strictEqual((await p.call('leaver', 'get', '/auth/me')).status, 200);
    takeover([person(1, 'leaver', [phone])]);
    await StandIn.tick();
    assert.strictEqual(await statusOf('leaver'), 'suspended');
    assert.notStrictEqual((await p.call('leaver', 'get', '/auth/me')).status, 200);
    assert.strictEqual(await blocked(phone.id), true);
    const other = await node(forgotten.id);
    assert.ok(other.is_quarantined || other.admission_hold, 'also a device that the stand-in did not know');
    assert.strictEqual((await lift(1)).status, 200);
    assert.strictEqual(await statusOf('leaver'), 'active');
  });

  it('blocks also the last administrator of the platform', async () => {
    const others = "UPDATE users SET status = $1 WHERE role = 'super-admin' AND id <> 'boss' AND status = $2";
    await p.pool.query(others, ['suspended', 'active']);
    try {
      takeover([person(1, 'boss')]);
      await StandIn.tick();
      assert.strictEqual(await statusOf('boss'), 'suspended');
    } finally {
      await p.pool.query(others, ['active', 'suspended']);
      await p.pool.query("UPDATE users SET status = 'active' WHERE id = 'boss'");
      await p.signIn();
    }
  });

  it('forgets the codes once the stand-in could have asked for them, and keeps them otherwise', async () => {
    const home = () => {
      number += 1;
      s().judge.state = { ...s().judge.state, phase: 'home', commands: true, number, grant: s().grant(number, 'home') };
      Object.assign(s().standIn.state, { standing_in: false, stopped: true });
    };
    const left = async () => (await page()).codes.left;
    assert.strictEqual((await p.call('boss', 'post', '/stand-in/codes', p.own())).status, 200);
    takeover([], { kind: 'network' });
    await StandIn.tick();
    home();
    await StandIn.tick();
    assert.strictEqual(await left(), 10);
    takeover([]);
    await StandIn.tick();
    assert.strictEqual(await left(), 10);
    home();
    await StandIn.tick();
    assert.strictEqual(await left(), 0);
  });

  describe('of somebody who used this server meanwhile', () => {
    const shape = async () =>
      Object.fromEntries((await page()).held.filter((h) => h.kind !== 'change').map((h) => [`${h.kind} ${h.name}`, h]));
    const rules = async () => (await p.pool.query('SELECT id FROM acl_rules ORDER BY id')).rows.map((r) => r.id);
    let mallory = 0;
    let who;
    let friend;

    /** What they do in the hour: a device, a person, a role, a rule, access to a service, a group. */
    beforeEach(async () => {
      mallory += 1;
      who = `mallory-${mallory}`;
      friend = `friend-${mallory}`;
      await p.person(who, 'super-admin', 'admin');
      await p.person(`helper-${mallory}`);
      await p.signIn();
      await p.pool.query("UPDATE users SET created_at = NOW() - INTERVAL '9 days'");
      const nas = await p.device(`shelf-${mallory}`, 'keeper');
      const old = await p.device(`${who}-old`, who);
      await p.pool.query("UPDATE nodes SET created_at = NOW() - INTERVAL '9 days'");
      await StandIn.tick();
      takeover([], { kind: 'people' });
      s().standIn.silent = true;
      await Calls.hello();

      const done = async (res, status) => assert.strictEqual((await res).status, status, (await res).text);
      const invited = await p.call('boss', 'post', `/organizations/${p.ORG}/invitations`, {});
      assert.strictEqual(invited.body.code, 'stand_in_waits', 'this server heard that it is not in command');
      // From here on as if it had not.
      await p.pool.query('UPDATE stand_in SET running_until = NULL');
      await require('../services/StandInState').read();
      const own = await p.device(`${who}-new`, who);
      const invite = await p.call(who, 'post', `/organizations/${p.ORG}/invitations`, {});
      assert.strictEqual(invite.status, 201, invite.text);
      const token = invite.body.token ?? invite.body.invitation.token;
      const body = { token, username: friend, password: 'Correct horse battery 1', email: `${friend}@example.test` };
      await done(request(p.app).post('/api/invitations/accept').send(body), 201);
      const { id: friendId } = await p.one('SELECT id FROM users WHERE username = $1', [friend]);
      friend = friendId;
      await p.device(`${who}-friend`, friend);
      await done(p.call(who, 'put', `/organizations/${p.ORG}/members/helper-${mallory}`, { role: 'admin' }), 200);
      await done(
        p.call(who, 'post', '/acl/rules', {
          id: `door-${mallory}`,
          source_cidr: `${own.overlay}/32`,
          destination_cidr: `${nas.overlay}/32`,
          protocol: 'TCP',
          port_start: 22,
          port_end: 22,
          action: 'ACCEPT',
          description: 'door'
        }),
        201
      );
      await p.pool.query(
        'INSERT INTO services (id, organization_id, node_id, name, port) VALUES ($1::text, $2, $3, $1::text, 443)',
        [`photos-${mallory}`, p.ORG, nas.id]
      );
      await p.pool.query(
        "INSERT INTO service_grants (id, service_id, subject, user_id, created_by) VALUES ($1, $2, 'user', 'member', $3)",
        [`grant-${mallory}`, `photos-${mallory}`, who]
      );
      await settleAuditWrites();
      s().standIn.silent = false;
      again([person(1, who, [old])]);
      await StandIn.tick();
    });

    it('stops all of it with the block, and lists it', async () => {
      const held = await shape();
      assert.deepStrictEqual(
        Object.keys(held).sort(),
        [
          `access photos-${mallory}`,
          `device ${who}-friend`,
          `device ${who}-new`,
          `person friend-${mallory}`,
          `role helper-${mallory}`,
          'rule door'
        ].sort()
      );
      assert.ok(Object.values(held).every((h) => h.stopped && h.because_of === who));
      assert.strictEqual(await statusOf(who), 'suspended');
      assert.strictEqual(await statusOf(friend), 'suspended');
      for (const id of [`${who}-new`, `${who}-friend`]) {
        const row = await node(id);
        assert.ok(row.admission_hold || row.is_quarantined, id);
      }
      assert.ok(!(await rules()).includes(`door-${mallory}`));
      assert.strictEqual(
        (await p.pool.query('SELECT 1 FROM service_grants WHERE id = $1', [`grant-${mallory}`])).rowCount,
        0
      );
      const role = await p.one('SELECT role FROM memberships WHERE user_id = $1', [`helper-${mallory}`]);
      assert.strictEqual(role.role, 'member');
      assert.strictEqual(await statusOf(`helper-${mallory}`), 'active', 'who only got a role keeps the account');
      // Reading the list once more stops nothing twice.
      await StandIn.tick();
      assert.deepStrictEqual(await shape(), held);
    });

    it('gives back one thing with each yes', async () => {
      const held = await shape();
      const say = async (name, decision) => {
        const res = await answer(held[name].id, decision);
        assert.strictEqual(res.status, 200, res.text);
      };
      await say('rule door', 'yes');
      assert.ok((await rules()).includes(`door-${mallory}`));
      await say(`access photos-${mallory}`, 'yes');
      assert.strictEqual(
        (await p.pool.query('SELECT 1 FROM service_grants WHERE id = $1', [`grant-${mallory}`])).rowCount,
        1
      );
      await say(`role helper-${mallory}`, 'yes');
      const role = await p.one('SELECT role FROM memberships WHERE user_id = $1', [`helper-${mallory}`]);
      assert.strictEqual(role.role, 'admin');
      await say(`person friend-${mallory}`, 'yes');
      assert.strictEqual(await statusOf(friend), 'active');
      await say(`device ${who}-friend`, 'yes');
      assert.strictEqual((await node(`${who}-friend`)).admission_hold, null);
      assert.strictEqual(await statusOf(who), 'suspended');
      assert.strictEqual((await answer(held['rule door'].id, 'yes')).status, 409);
      assert.ok((await p.events('STAND_IN_HELD_RETURNED')).length >= 5);
    });

    it('leaves the rest for good, and asks an administrator of the platform alone', async () => {
      const held = await shape();
      const one = held[`device ${who}-friend`];
      assert.strictEqual((await p.call('keeper', 'post', `/stand-in/held/${one.id}`, { decision: 'yes' })).status, 403);
      assert.strictEqual((await answer(one.id, 'maybe')).status, 400);
      assert.strictEqual((await answer(crypto.randomUUID(), 'yes')).status, 404);
      assert.strictEqual((await answer(one.id, 'leave')).status, 200);
      assert.strictEqual((await node(`${who}-friend`)).admission_hold, 'rejected');
      assert.strictEqual((await answer(held['rule door'].id, 'leave')).status, 200);
      assert.ok(!(await rules()).includes(`door-${mallory}`));
      assert.strictEqual((await shape())['rule door'], undefined);
      assert.ok((await p.events('STAND_IN_HELD_LEFT')).length >= 2);
    });
  });
});
