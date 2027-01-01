// Survival mode, the side of this server (ADR 0097): switching it on, what the stand-in is given, what each device is told, and
// what a start asks before anybody is answered. The judge and the stand-in are make-believe.
const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const request = require('supertest');
const { makePlatform } = require('./helpers/survival');
const { settle } = require('./helpers/settle');
const { validators, initContractSchemas, ajv } = require('../middleware/contractValidator');
const AccessMethodService = require('../services/AccessMethodService');
const AclEngine = require('../services/AclEngine');
const Envelope = require('../services/StandInEnvelope');
const { stateOf } = require('../services/StandInBox');
const NetmapService = require('../services/NetmapService');
const StandIn = require('../services/StandIn');
const State = require('../services/StandInState');
const { telegramOf } = require('../services/StandInTelegram');
const WholeNetwork = require('../services/WholeNetwork');

const key = () => crypto.randomBytes(32).toString('base64');
const box = () => require('../services/StandInCalls').sendBox({ timeoutMs: 300 });
const SHORT = { patienceMs: 700, pauseMs: 50 };

describe('survival mode at home', () => {
  let p, laptop, nas, old;
  const s = () => p.survival;
  const lift = async () => {
    const { id } = await p.one('SELECT id FROM stand_in_entries WHERE number = 2 AND n = 1');
    assert.strictEqual((await p.call('boss', 'post', `/stand-in/closed/${id}/lift`)).status, 200);
  };
  const mapOf = (id) => NetmapService.buildNetmap(id);
  const payloadOf = (envelope) => JSON.parse(Buffer.from(envelope.payload, 'base64').toString());

  before(async () => {
    if (validators.size === 0) initContractSchemas();
    p = await makePlatform();
    laptop = await p.device('laptop', 'member');
    nas = await p.device('nas', 'keeper');
    old = await p.device('old', 'other', { capable: false });
    await p.rule('r-1', laptop, nas, 445);
  });
  after(() => p.close());

  describe('while it is off', () => {
    it('asks nobody, tells no device anything and keeps nobody waiting', async () => {
      const map = await mapOf('laptop');
      await StandIn.begin();
      assert.strictEqual(StandIn.isAsking(), false);
      await StandIn.tick();
      await StandIn.look();
      await p.prepare();
      await StandIn.begin();
      assert.strictEqual(StandIn.isAsking(), false);
      await StandIn.tick();
      await StandIn.look();
      assert.deepStrictEqual(s().out, []);
      assert.strictEqual(map.stand_in, undefined);
      assert.deepStrictEqual(await mapOf('laptop'), map);
    });

    it('answers the page, and only an administrator of the platform', async () => {
      const res = await p.call('boss', 'get', '/stand-in');
      assert.strictEqual(res.status, 200, res.text);
      assert.strictEqual(res.body.on, false);
      assert.strictEqual(typeof res.body.telegram, 'boolean');
      for (const [method, path] of [
        ['get', ''],
        ['put', ''],
        ['delete', ''],
        ['post', '/prepare'],
        ['post', '/codes'],
        ['post', '/drill'],
        ['delete', '/drill'],
        ['post', `/held/${crypto.randomUUID()}`],
        ['post', `/closed/${crypto.randomUUID()}/lift`]
      ]) {
        for (const who of ['keeper', 'member']) {
          const answer = await p.call(who, method, `/stand-in${path}`, p.own(who));
          assert.strictEqual(answer.status, 403, `${who} ${method} ${path}`);
        }
      }
    });

    it('is switched on only with the password, a code, and a chat to write to', async () => {
      await p.prepare();
      const own = p.own();
      const put = (body, who = 'boss') => p.call(who, 'put', '/stand-in', { ...p.settings(), ...body });
      assert.notStrictEqual((await put({ recovery_code: own.recovery_code })).status, 200);
      assert.notStrictEqual((await put({ ...own, current_password: 'wrong' })).status, 200);
      const without = await put({ current_password: own.current_password });
      assert.deepStrictEqual([without.status, without.body.code], [400, 'second_factor_required']);
      const nobody = await put(p.own('second'), 'second');
      assert.deepStrictEqual([nobody.status, nobody.body.code], [409, 'no_telegram_chat']);
      for (const wrong of [
        { stand_in_url: 'http://standin.test' },
        { stand_in_url: 'https://a:b@standin.test' },
        { judge_key: 'abc' },
        { judge_key: p.settings().stand_in_key },
        { judge_key: (await p.row()).home_key },
        { backup_days: 91 }
      ]) {
        assert.strictEqual((await put({ ...p.own(), ...wrong })).status, 400, JSON.stringify(wrong));
      }
      assert.strictEqual((await p.row()).on_since, null);
      assert.deepStrictEqual(s().out, []);
    });
  });

  describe('once it is on', () => {
    beforeEach(() => p.on());

    it('gives the judge the settings, says so in the audit log, and shows no secret', async () => {
      const { settings } = s().judge;
      assert.deepStrictEqual(Object.keys(settings).sort(), [
        'bot_token',
        'box_number',
        'chat',
        'language',
        'person',
        'share_network',
        'share_people',
        'standin_key'
      ]);
      assert.deepStrictEqual(
        [settings.bot_token, settings.chat, settings.person, settings.language],
        [p.TOKEN, p.CHAT, p.CHAT, 'it']
      );
      assert.deepStrictEqual(await telegramOf('boss'), {
        token: p.TOKEN,
        chat: p.CHAT,
        person: p.CHAT,
        language: 'it'
      });
      assert.strictEqual(await telegramOf('second'), null);
      const res = await p.call('boss', 'get', '/stand-in');
      assert.strictEqual(res.body.on, true);
      assert.strictEqual(res.body.phase, 'home');
      assert.strictEqual(res.body.box.ready, true);
      const secrets = await State.secretsOf(await p.row());
      for (const secret of [p.TOKEN, secrets.key, secrets.credentials, ...Object.values(secrets.shares.judge)]) {
        assert.ok(!res.text.includes(secret));
        assert.ok(!JSON.stringify(await p.row()).includes(secret), 'sealed in the database');
      }
      assert.ok((await p.events('STAND_IN_ON')).length > 0);
    });

    it('sends a box that opens with both halves, for the devices that know a stand-in alone', async () => {
      const box = s().standIn.boxes.at(-1);
      assert.ok(box.number > s().judge.settings.box_number);
      const { nodes } = s().openBox('network');
      assert.deepStrictEqual(nodes.map((n) => n.node_id).sort(), ['laptop', 'nas']);
      const mine = nodes.find((n) => n.node_id === 'laptop');
      assert.strictEqual(mine.public_key, laptop.key);
      const { stand_in: told } = await mapOf('laptop');
      assert.strictEqual(mine.credential_sha256, Envelope.sha256(told.credential));
      const state = Envelope.open('node-state', mine.state, told.home_key);
      assert.strictEqual(state.node_id, 'laptop');
      assert.deepStrictEqual(state.peers, [
        { public_key: nas.key, overlay: [`${nas.overlay}/32`, `fd00:70::${nas.overlay.split('.')[3]}/128`] }
      ]);
      assert.strictEqual(state.acl.outbound_rules.length, 1);
      const people = s().openBox('people');
      assert.deepStrictEqual(people.codes, []);
      assert.deepStrictEqual(
        people.devices.find((d) => d.name === 'old'),
        { public_key: old.key, name: 'old', person: 'other' }
      );
      assert.ok(people.people.some((one) => one.id === 'member' && one.name === 'member'));
      assert.throws(() => Envelope.openPart('people', box.number, box.people, { judge: {}, stand_in: {} }), /half/);
    });

    it('tells each capable device of the stand-in, in a map that the contract allows', async () => {
      const map = await mapOf('laptop');
      const validate = validators.get('NetmapResponse');
      assert.ok(validate(map), ajv.errorsText(validate.errors));
      assert.deepStrictEqual(Object.keys(map.stand_in).sort(), [
        'backup_days',
        'credential',
        'grant',
        'home_key',
        'judge_key',
        'read',
        'server_key',
        'url'
      ]);
      assert.strictEqual(map.stand_in.url, 'https://standin.test');
      assert.match(map.stand_in.credential, /^nso1_[0-9a-f]{64}$/);
      assert.notStrictEqual(map.stand_in.credential, (await mapOf('nas')).stand_in.credential);
      assert.strictEqual(payloadOf(map.stand_in.grant).kind, 'home');
      assert.strictEqual((await mapOf('old')).stand_in, undefined);
      assert.deepStrictEqual(await mapOf('laptop'), map, 'the same map for the same database');
    });

    it('takes the credential for the stand-in nowhere', async () => {
      const { credential } = (await mapOf('laptop')).stand_in;
      for (const path of ['/v4/control/netmap', '/v4/control/heartbeat']) {
        const res = await request(p.app)
          .post(path)
          .set('Authorization', `Bearer ${credential}`)
          .send({ node_id: 'laptop' });
        assert.ok([401, 403].includes(res.status), `${path}: ${res.status}`);
      }
    });

    it('sends a changed box soon, and none when nothing changed', async () => {
      const sent = () => s().standIn.boxes.length;
      await StandIn.look();
      await StandIn.look();
      const first = sent();
      await StandIn.look();
      assert.strictEqual(sent(), first);
      await p.pool.query("UPDATE nodes SET is_quarantined = TRUE WHERE id = 'nas'");
      await AclEngine.bumpNetmap();
      await StandIn.look();
      assert.strictEqual(sent(), first, 'gathered first');
      await StandIn.look();
      assert.strictEqual(sent(), first + 1);
      const { nodes } = s().openBox('network');
      assert.deepStrictEqual(
        nodes.map((n) => n.node_id),
        ['laptop']
      );
      assert.deepStrictEqual(payloadOf(nodes[0].state).peers, []);
      await p.pool.query("UPDATE nodes SET is_quarantined = FALSE WHERE id = 'nas'");
      await AclEngine.bumpNetmap();
    });

    it('goes on with a stand-in that is silent, refuses or never answers', async () => {
      const box = () => require('../services/StandInCalls').sendBox({ timeoutMs: 100 });
      for (const [how, word] of [
        [{ silent: true }, 'silent'],
        [{ refuses: 401 }, 'refuses'],
        [{ refuses: 500 }, 'answers_wrong'],
        [{ hangs: true }, 'silent']
      ]) {
        Object.assign(s().standIn, { silent: false, refuses: 0, hangs: false }, how);
        assert.strictEqual(await box(), false);
        assert.strictEqual((await p.row()).stand_in_trouble, word);
      }
      Object.assign(s().standIn, { silent: false, refuses: 0, hangs: false });
      assert.strictEqual(await box(), true);
      assert.strictEqual((await p.row()).stand_in_trouble, null);
    });

    it('says in time that the certificate of the stand-in is not renewed', async () => {
      const trouble = async (days) => {
        const ends = days === undefined ? undefined : Math.floor(Date.now() / 1000) + days * 86_400;
        s().standIn.state = { ...s().standIn.state, certificate_ends: ends };
        // The box that goes out afterwards does not hide it.
        await StandIn.tick();
        await require('../services/StandInCalls').sendBox();
        return (await p.row()).stand_in_trouble;
      };
      assert.strictEqual(await trouble(15), null);
      assert.strictEqual(await trouble(13), 'certificate_ends');
      // One that does not tell, because it is older, is no trouble.
      assert.strictEqual(await trouble(undefined), null);
    });

    it('gives a judge that lost everything the settings again, with new halves and a new box', async () => {
      const [before, boxes] = [s().judge.settings, s().standIn.boxes.length];
      Object.assign(s().judge.state, { lost: true, phase: 'lost' });
      await StandIn.tick();
      assert.notStrictEqual(s().judge.settings.share_people, before.share_people);
      assert.ok(s().standIn.boxes.length > boxes);
      assert.ok(s().openBox('people').people.length > 0);
      const setups = s().judge.asked.filter((r) => r.event === 'setup').length;
      await StandIn.tick();
      assert.strictEqual(s().judge.asked.filter((r) => r.event === 'setup').length, setups, 'and once');
    });

    it('repeats the challenge of a judge that remembers nothing, also a newer one', async () => {
      Object.assign(s().judge, { challenge: 'a'.repeat(32) });
      Object.assign(s().judge.state, { lost: true, phase: 'lost' });
      await StandIn.tick();
      const setup = s()
        .judge.asked.filter((r) => r.event === 'setup')
        .at(-1);
      assert.strictEqual(setup.challenge, 'a'.repeat(32));
      assert.strictEqual((await p.row()).phase, 'home');
    });

    it('goes on from where the other two had counted after its clock went back', async () => {
      const ahead = Date.now() + 365 * 86_400_000;
      s().judge.counter = ahead;
      s().standIn.counter = ahead + 5;
      s().standIn.boxes.at(-1).number = Math.floor(ahead / 1000);
      await StandIn.tick();
      const [judge, list] = [s().judge.asked.at(-1), s().standIn.asked.at(-1)];
      assert.ok(judge.counter > ahead && list.counter > ahead + 5);
      assert.strictEqual(await box(), true);
      assert.ok(s().standIn.boxes.at(-1).number > ahead / 1000);
      const { judge_trouble: one, stand_in_trouble: two } = await p.row();
      assert.deepStrictEqual([one, two], [null, null]);
    });

    it('lets neither of the two spoil the count of the other, or name a number that no clock makes', async () => {
      const counts = async () => {
        const row = await p.row();
        return ['counter', 'stand_in_counter', 'box_number'].map((name) => Number(row[name]));
      };
      const far = 9_007_199_254_740_000;
      const start = await counts();
      const real = [s().judge.counter, s().standIn.counter];
      s().standIn.counter = far;
      await StandIn.tick();
      let row = await p.row();
      assert.deepStrictEqual([row.stand_in_trouble, row.judge_trouble], ['answers_wrong', null]);
      for (const [i, count] of (await counts()).entries()) assert.ok(count < start[i] + 3_600_000);

      s().standIn.counter = start[1] + 40 * 365 * 86_400_000;
      await StandIn.tick();
      row = await p.row();
      assert.strictEqual(row.stand_in_trouble, null);
      const [ofJudge, ofStandIn] = await counts();
      assert.ok(ofStandIn >= s().standIn.counter && ofJudge < start[0] + 3_600_000);

      s().judge.counter = far;
      await StandIn.tick();
      assert.strictEqual((await p.row()).judge_trouble, 'answers_wrong');
      s().judge.counter = real[0];

      s().standIn.boxes.at(-1).number = 2 ** 45;
      assert.strictEqual(await box(), false);
      assert.strictEqual((await p.row()).stand_in_trouble, 'answers_wrong');
      assert.ok((await counts())[2] < start[2] + 3600);
      s().standIn.boxes.pop();
      assert.strictEqual(await box(), true);
    });

    it('leaves no box with somebody who was erased, and none that the old halves open', async () => {
      const calls = require('../services/StandInCalls');
      const halves = s().judge.settings.share_people;
      const erased = () => s().standIn.boxes.at(-1).erase;
      for (const [make, erase] of [
        [
          `INSERT INTO users (id, username, email, password_hash, role, organization_id)
           SELECT 'leaver', 'leaver', 'leaver@example.test', password_hash, 'user', organization_id FROM users WHERE id = 'member'`,
          "DELETE FROM users WHERE id = 'leaver'"
        ],
        [
          "INSERT INTO compartments (id, organization_id, name, slug) SELECT 'cmp-gone', organization_id, 'gone', 'gone' FROM users WHERE id = 'member'",
          "DELETE FROM compartments WHERE id = 'cmp-gone'"
        ]
      ]) {
        await p.pool.query(make);
        assert.strictEqual(await calls.sendBox({ onlyIfChanged: true }), true);
        assert.strictEqual(erased(), undefined);
        await p.pool.query(erase);
        assert.strictEqual(await calls.sendBox({ onlyIfChanged: true }), true);
        assert.strictEqual(erased(), true, 'at once');
        await StandIn.tick();
        assert.strictEqual(erased(), true);
        assert.ok(s().openBox('people').people.length > 0);
        assert.strictEqual((await p.pool.query('SELECT 1 FROM stand_in_erasures')).rowCount, 0);
        assert.strictEqual(await box(), true);
        assert.strictEqual(erased(), undefined, 'and once');
      }
      assert.notStrictEqual(s().judge.settings.share_people, halves);
      await p.pool.query("DELETE FROM users WHERE id = 'nobody-there'");
      assert.strictEqual((await p.pool.query('SELECT 1 FROM stand_in_erasures')).rowCount, 0);
    });

    it('gives the key of a device in a hidden group with its person, without a name', async () => {
      await p.pool.query(
        `INSERT INTO compartments (id, organization_id, name, slug, is_hidden) SELECT 'cmp-hid', organization_id, 'hid', 'hid', TRUE FROM users WHERE id = 'member'`
      );
      const phone = await p.device('phone-hid', 'member', { more: { compartment_id: 'cmp-hid' } });
      assert.strictEqual(await box(), true);
      const people = s().openBox('people');
      assert.ok(!people.devices.some((d) => d.public_key === phone.key));
      assert.ok(!JSON.stringify(people).includes('phone-hid'));
      assert.deepStrictEqual(people.people.find((one) => one.id === 'member').keys, [phone.key]);
      assert.strictEqual(people.people.find((one) => one.id === 'keeper').keys, undefined);
      await p.pool.query("DELETE FROM nodes WHERE id = 'phone-hid'");
      await p.pool.query("DELETE FROM compartments WHERE id = 'cmp-hid'");
      await StandIn.tick();
    });

    it('names only people whose account is active', async () => {
      const names = async () => {
        assert.strictEqual(await box(), true);
        return s()
          .openBox('people')
          .people.map((one) => one.id);
      };
      assert.ok((await names()).includes('other'));
      await p.pool.query("UPDATE users SET status = 'suspended' WHERE id = 'other'");
      assert.ok(!(await names()).includes('other'));
      await p.pool.query("UPDATE users SET status = 'active' WHERE id = 'other'");
      await StandIn.tick();
    });

    it('gives a rule and a peer the end of the device that it lets in', async () => {
      const soon = new Date(Math.floor(Date.now() / 1000) * 1000 + 7_200_000);
      const inBox = async () => {
        assert.strictEqual(await box(), true);
        const state = payloadOf(
          s()
            .openBox('network')
            .nodes.find((n) => n.node_id === 'nas').state
        );
        const until = state.acl.inbound_rules.find((r) => r.allowed_peer_vip === laptop.overlay)?.until;
        assert.strictEqual(state.peers.find((one) => one.public_key === laptop.key).ends_at, until);
        return until;
      };
      const set = (sql, values = []) => p.pool.query(`UPDATE nodes SET ${sql} WHERE id = 'laptop'`, values);
      assert.strictEqual(await inBox(), undefined);
      await set('key_expires_at = $1, key_auto_renew = FALSE', [soon]);
      assert.strictEqual(await inBox(), soon.toISOString().replace('.000', ''));
      await set('key_auto_renew = TRUE');
      assert.strictEqual(await inBox(), undefined, 'use renews it, and home would not end it either');
      await set('key_expires_at = NULL');
    });

    it('believes no grant of anybody but the judge', async () => {
      const { number, home_grant: grant } = await p.row();
      const other = Envelope.newPair();
      const forged = { number: 9, kind: 'home', server_key: s().homeKey(), issued_at: s().now(), not_after: 0 };
      s().judge.state.grant = Envelope.sign('grant', forged, other.privateKey);
      s().judge.state.number = 9;
      await StandIn.tick();
      const now = await p.row();
      assert.deepStrictEqual([now.number, now.home_grant, now.judge_trouble], [number, grant, 'answers_wrong']);
    });

    it('never lowers the highest number', async () => {
      s().judge.state = { ...s().judge.state, number: 7, grant: s().grant(7, 'home') };
      await StandIn.tick();
      s().judge.state = { ...s().judge.state, number: 2, grant: s().grant(2, 'home') };
      await StandIn.tick();
      const now = await p.row();
      assert.deepStrictEqual([Number(now.number), Number(now.home_grant_number)], [7, 7]);
      assert.strictEqual(payloadOf(JSON.parse(now.home_grant)).number, 7);
    });

    it('keeps what a newer grant says when an older one is taken in at the same moment', async () => {
      const State = require('../services/StandInState');
      const before = await p.row();
      const older = (Number(before.home_grant_number) || 0) + 1;
      const other = await p.pool.connect();
      try {
        await other.query('BEGIN');
        await other.query('SELECT 1 FROM stand_in FOR UPDATE');
        const remembered = State.rememberGrant(s().grant(older, 'people'));
        const waits = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
        const until = Date.now() + 5000;
        while (!(await other.query(waits)).rowCount) {
          assert.ok(Date.now() < until, 'the grant does not wait for the row');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        // The judge says meanwhile that this server commands again.
        await other.query('UPDATE stand_in SET home_grant_number = $1, number = $1, running_until = NULL', [older + 1]);
        await other.query('COMMIT');
        await remembered;
        assert.strictEqual((await p.row()).running_until, null, 'nobody else commands');
      } finally {
        other.release();
        await p.pool.query(
          `UPDATE stand_in SET number = $1, home_grant_number = $2, running_number = $3, running_until = $4, people_number = $5,
                  away_number = $6, away_since = $7, unread_number = $8`,
          [
            'number',
            'home_grant_number',
            'running_number',
            'running_until',
            'people_number',
            'away_number',
            'away_since',
            'unread_number'
          ].map((name) => before[name])
        );
      }
    });

    it('makes codes that are shown once, kept as hashes, and only for who made them', async () => {
      const refused = await p.call('boss', 'post', '/stand-in/codes', { ...p.own(), recovery_code: undefined });
      assert.strictEqual(refused.status, 400);
      const res = await p.call('boss', 'post', '/stand-in/codes', p.own());
      assert.strictEqual(res.status, 200, res.text);
      assert.strictEqual(new Set(res.body.codes).size, 10);
      for (const code of res.body.codes) assert.match(code, /^([0-9a-hjkmnp-z]{4}-){5}[0-9a-hjkmnp-z]{4}$/);
      const { rows } = await p.pool.query('SELECT * FROM stand_in_codes');
      assert.ok(!res.body.codes.some((code) => JSON.stringify(rows).includes(code)));
      await require('../services/StandInCalls').sendBox();
      const plain = (code) => crypto.createHash('sha256').update(code.replaceAll('-', '')).digest('hex');
      assert.deepStrictEqual(s().openBox('people').codes, [
        { person: 'boss', sha256: res.body.codes.map(plain).sort() }
      ]);
      const page = await p.call('boss', 'get', '/stand-in');
      assert.strictEqual(page.body.codes.left, 10);
      assert.ok(!res.body.codes.some((code) => page.text.includes(code)));
      const again = await p.call('boss', 'post', '/stand-in/codes', p.own());
      assert.ok(!again.body.codes.includes(res.body.codes[0]));
      assert.strictEqual((await p.call('boss', 'get', '/stand-in')).body.codes.left, 10, 'in place of the first');
    });

    it('makes no codes when the mode is switched off meanwhile', async () => {
      const { rows: before } = await p.pool.query('SELECT sha256 FROM stand_in_codes ORDER BY 1');
      const other = await p.pool.connect();
      try {
        await other.query('BEGIN');
        await other.query('UPDATE stand_in SET on_since = NULL');
        const answer = p.call('boss', 'post', '/stand-in/codes', p.own()).then((r) => r);
        const waits = "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
        const until = Date.now() + 5000;
        while (!(await other.query(waits)).rowCount) {
          assert.ok(Date.now() < until, 'the codes do not wait for the row');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await other.query('COMMIT');
        const res = await answer;
        assert.deepStrictEqual([res.status, res.body.code], [409, 'not_on']);
      } finally {
        other.release();
        await p.pool.query('UPDATE stand_in SET on_since = NOW()');
      }
      const { rows: after } = await p.pool.query('SELECT sha256 FROM stand_in_codes ORDER BY 1');
      assert.deepStrictEqual(after, before);
    });

    it('falls silent for a drill, and speaks again at its end', async () => {
      const res = await p.call('boss', 'post', '/stand-in/drill', p.own());
      assert.strictEqual(res.status, 200, res.text);
      s().out.length = 0;
      await StandIn.tick();
      await StandIn.look();
      assert.deepStrictEqual(s().out, []);
      const codes = await p.call('boss', 'post', '/stand-in/codes', p.own());
      assert.deepStrictEqual([codes.status, codes.body.code], [409, 'stand_in_commands']);
      assert.strictEqual((await p.call('boss', 'delete', '/stand-in/drill')).status, 200);
      assert.ok(s().out.length > 0);
      assert.strictEqual((await p.row()).drill_until, null);
      assert.strictEqual((await p.call('boss', 'delete', '/stand-in/drill')).status, 404);
      await p.pool.query("UPDATE stand_in SET drill_until = NOW() - INTERVAL '1 minute'");
      s().out.length = 0;
      await StandIn.tick();
      assert.ok(s().out.length > 0, 'and by itself when the time is over');
    });

    it('tells the judge when it is switched off, until it was heard', async () => {
      const off = (body = p.own()) => p.call('boss', 'delete', '/stand-in', body);
      assert.notStrictEqual((await off({})).status, 200);
      s().judge.silent = true;
      const res = await off();
      assert.strictEqual(res.status, 200, res.text);
      assert.deepStrictEqual([res.body.on, res.body.judge_still_on], [false, true]);
      const { stand_in: now, stand_in_over: over } = await mapOf('laptop');
      assert.deepStrictEqual(
        [now, over],
        [undefined, { retired: [p.settings().stand_in_key], lifted: [], backup_days: over.backup_days }]
      );
      s().judge.silent = false;
      await StandIn.tick();
      assert.strictEqual(s().judge.asked.at(-1).event, 'off');
      assert.strictEqual((await p.row()).ending, false);
      s().out.length = 0;
      await StandIn.tick();
      assert.deepStrictEqual(s().out, []);
    });

    it('tells of the chat that is written to while it is on, and of the own one of whoever looks while it is off', async () => {
      const told = async (who) => (await p.call(who, 'get', '/stand-in')).body.telegram;
      // Whoever switched it on has lost their chat since, and boss has one.
      await p.pool.query("UPDATE stand_in SET chosen_by = 'second'");
      assert.deepStrictEqual([await told('boss'), await told('second')], [false, false]);
      assert.strictEqual((await p.call('boss', 'delete', '/stand-in', p.own())).status, 200);
      assert.deepStrictEqual([await told('boss'), await told('second')], [true, false]);
    });

    it('gives every device a new credential when it is switched on again, and none when a setting changes', async () => {
      const told = async () => (await mapOf('laptop')).stand_in.credential;
      const save = async () => {
        const res = await p.call('boss', 'put', '/stand-in', { ...p.settings(), ...p.own() });
        assert.strictEqual(res.status, 200, res.text);
      };
      const first = await told();
      await save();
      assert.strictEqual(await told(), first);
      assert.strictEqual((await p.call('boss', 'delete', '/stand-in', p.own())).status, 200);
      await save();
      const second = await told();
      assert.notStrictEqual(second, first);
      const known = s()
        .openBox('network')
        .nodes.map((node) => node.credential_sha256);
      assert.deepStrictEqual(
        [first, second].map((credential) => known.includes(Envelope.sha256(credential))),
        [false, true]
      );
    });

    it('leaves a judge that knows no "off" with halves that open nothing', async () => {
      const box = s().standIn.boxes.at(-1);
      s().judge.knowsOff = false;
      assert.strictEqual((await p.call('boss', 'delete', '/stand-in', p.own())).status, 200);
      assert.strictEqual((await p.row()).ending, false);
      assert.throws(() => s().openBox('network', box));
    });

    it('leaves the stand-in an empty box before everything here is erased, and does not wait for it', async () => {
      const { emptyBeforeErasure } = require('../services/StandInCalls');
      await emptyBeforeErasure();
      assert.deepStrictEqual(s().openBox('network'), { nodes: [] });
      assert.deepStrictEqual(s().openBox('people'), { codes: [], people: [], devices: [] });
      assert.deepStrictEqual(s().standIn.boxes.at(-1).relay_keys, []);
      assert.strictEqual(s().standIn.boxes.at(-1).erase, true);
      assert.strictEqual(s().judge.asked.at(-1).event, 'off');
      s().out.length = 0;
      await emptyBeforeErasure();
      assert.deepStrictEqual(s().out, [], 'while it is off nobody is asked');
      await p.on();
      Object.assign(s().judge, { hangs: true });
      Object.assign(s().standIn, { hangs: true });
      const began = Date.now();
      await emptyBeforeErasure(200);
      assert.ok(Date.now() - began < 2000);
    });

    it('is not switched off or changed while the stand-in commands', async () => {
      s().judge.state = {
        ...s().judge.state,
        phase: 'survival',
        commands: false,
        number: 2,
        grant: s().grant(2, 'network')
      };
      await StandIn.tick();
      for (const [method, body, path = ''] of [
        ['delete', p.own()],
        ['put', { ...p.settings(), ...p.own() }],
        ['post', p.own(), '/codes']
      ]) {
        const res = await p.call('boss', method, `/stand-in${path}`, body);
        assert.deepStrictEqual([res.status, res.body.code], [409, 'stand_in_commands']);
      }
    });

    it('starts from the beginning after a restore, and never below what it had', async (t) => {
      s().judge.state.number = 5;
      s().judge.state.grant = s().grant(5, 'home');
      await p.pool.query('UPDATE stand_in SET read_number = 4, read_up_to = 3, read_whole = TRUE');
      await StandIn.tick();
      const whole = await p.row();
      if (settle() === null) return t.skip('no psql here');
      assert.deepStrictEqual(await p.row(), whole, 'a server that was only off goes on');
      settle('--restored');
      await p.signIn();
      const now = await p.row();
      assert.deepStrictEqual(
        [now.read_number, Number(now.read_up_to), now.read_whole, now.settings_hash, Number(now.number)],
        [null, 0, false, null, 5]
      );
      const halves = s().judge.settings;
      // The judge has gone on meanwhile.
      s().judge.state.number = 8;
      s().judge.state.grant = s().grant(8, 'home');
      await StandIn.tick();
      assert.strictEqual(Number((await p.row()).number), 8);
      assert.notStrictEqual(s().judge.settings.share_network, halves.share_network);
      assert.ok(s().openBox('network').nodes.length > 0);
    });
  });

  describe('the box of a gateway', () => {
    it('has nothing of what stays good at home', async () => {
      const saved = process.env.NERONET_REALITY_DEST;
      process.env.NERONET_REALITY_DEST = 'www.example.com:443';
      const reality = AccessMethodService.generateVlessParams('www.example.com:443');
      const awg = AccessMethodService.generateAwgParams();
      await p.device('gateway', 'keeper', {
        more: {
          role: 'RELAY',
          profile_gateway_endpoint: 'gateway.example:51820',
          last_heartbeat: new Date(),
          endpoints: JSON.stringify([
            { ip_address: '203.0.113.77', port: 51820, protocol: 'udp', is_stun_discovered: true },
            { ip_address: '192.168.77.7', port: 51820, protocol: 'udp', is_stun_discovered: false }
          ]),
          awg_port: 51999,
          vless_port: 8443,
          lan_whole: true,
          lan_networks: ['192.168.77.0/24'],
          node_capabilities: [
            'stand-in-v1',
            'awg-v1',
            'awg-v2',
            'awg-v3',
            'vless-v1',
            WholeNetwork.CAPABILITY,
            'derp-v2'
          ]
        }
      });
      const psk = key();
      const uuid = crypto.randomUUID();
      const phone = await p.device('phone', 'member', {
        capable: false,
        more: { device_kind: 'profile', access_method: 'vless-reality', vless_uuid: uuid, preshared_key: psk }
      });
      await p.pool.query(
        `UPDATE organizations SET allowed_access_methods = ARRAY['wireguard','amneziawg','vless-reality'], vless_params = $2,
                awg_params = $3 WHERE id = $1`,
        [p.ORG, reality, awg]
      );
      await p.rule('r-2', phone, nas, 443);
      try {
        const home = await p.call('keeper', 'post', '/services', {
          node_id: 'gateway',
          name: 'whole-home',
          kind: 'network',
          lan_network: '192.168.77.0/24',
          lan_names: [{ name: 'strongbox', host: '192.168.77.50' }],
          access: [{ subject: 'user', id: 'member', minutes: null }]
        });
        assert.strictEqual(home.status, 201, home.text);
        await p.on();
        const map = await mapOf('gateway');
        const text = JSON.stringify(map);
        const pskHex = Buffer.from(psk, 'base64').toString('hex');
        const secrets = { 'the key of REALITY': reality.private_key, uuid, 'the preshared key': pskHex };
        for (const [what, secret] of Object.entries(secrets)) assert.ok(text.includes(secret), `the map has ${what}`);
        assert.ok(text.includes(awg.header_protection_key), 'the map has the key of the headers');
        assert.ok(text.includes('192.168.77.0/24'), 'the map has the network of the home');
        secrets['the key of the headers'] = awg.header_protection_key;

        const box = s().standIn.boxes.at(-1);
        const network = s().openBox('network');
        const states = network.nodes.map((n) => payloadOf(n.state));
        const open = JSON.stringify([{ ...box, network: 0, people: 0 }, network, states, s().openBox('people')]);
        for (const [what, secret] of Object.entries({
          ...secrets,
          'the preshared key as it is stored': psk,
          'a short id': reality.short_ids[0],
          'the network of the home': '192.168.77',
          'the range it is reached at': home.body.service.mapped_network.split('/')[0],
          'a name at home': 'strongbox',
          'the address of the gateway': '203.0.113.77',
          'the bot': p.TOKEN,
          'the credential for the stand-in': map.stand_in.credential
        })) {
          assert.ok(!open.includes(secret), `${what} is in the box`);
        }
        for (const name of ['gateway.example', 'about-r', '"phone"', '"laptop"']) {
          const inNetwork = JSON.stringify(states)
            .replaceAll('"node_id":"laptop"', '')
            .replaceAll('"node_id":"phone"', '');
          assert.ok(!inNetwork.includes(name), `${name} is in the part that opens by itself`);
        }
        const state = states.find((one) => one.node_id === 'gateway');
        assert.ok(
          state.peers.some((peer) => peer.acl),
          'what the gateway lets its phones do is there'
        );
      } finally {
        if (saved === undefined) delete process.env.NERONET_REALITY_DEST;
        else process.env.NERONET_REALITY_DEST = saved;
        await p.pool.query("DELETE FROM acl_rules WHERE id = 'r-2'");
        await p.pool.query("DELETE FROM services WHERE node_id = 'gateway'");
        await p.pool.query("DELETE FROM nodes WHERE id IN ('phone', 'gateway')");
      }
    });

    it('takes no field that nobody named, wherever a later version puts it', () => {
      const policy = (at) => ({
        node_id: 'gateway',
        overlay_ipv4: '100.64.0.1',
        epoch: 3,
        inbound_rules: [
          {
            allowed_peer_vip: '100.64.0.2',
            protocol: 'tcp',
            port_ranges: [{ start: 1, end: 2, [`later${at}`]: 'SECRET' }],
            action: 'ACCEPT',
            is_directional: true,
            until: '2027-01-15T08:00:00Z',
            link_hash: 'SECRET'
          }
        ],
        outbound_rules: [],
        secret: 'SECRET'
      });
      const peer = {
        node_id: 'phone',
        public_key_hex: 'ab'.repeat(32),
        allowed_ips: ['100.64.0.2/32', '192.168.77.0/24', '0.0.0.0/0', '100.64.9.9/32'],
        endpoints: ['SECRET'],
        name: 'SECRET',
        dns_name: 'SECRET',
        preshared_key_hex: 'SECRET',
        vless_uuid: 'SECRET',
        stealth: { header_protection_key: 'SECRET' },
        lan_access: ['SECRET'],
        exit: { id: 'SECRET' },
        connection_order: ['SECRET'],
        acl: policy(1)
      };
      const map = {
        version: 7,
        self: {
          vless: { private_key: 'SECRET' },
          awg: { params: { header_protection_key: 'SECRET' } },
          door_certificate: { key: 'SECRET' },
          door_pages: ['SECRET'],
          links: ['SECRET'],
          lan_networks: ['SECRET']
        },
        peers: [peer],
        acl: policy(2),
        routes: ['SECRET'],
        dns: { services: ['SECRET'] },
        exit_clients: ['SECRET'],
        membership_list: 'SECRET',
        identities: ['SECRET'],
        stand_in: { credential: 'SECRET' }
      };
      const state = stateOf('gateway', map, new Set(['100.64.0.2/32']), new Map(), { madeAt: 1, backupDays: 30 });
      assert.ok(!JSON.stringify(state).includes('SECRET'));
      assert.deepStrictEqual(Object.keys(state).sort(), [
        'acl',
        'backup_days',
        'made_at',
        'node_id',
        'number',
        'peers'
      ]);
      assert.deepStrictEqual(state.peers[0].overlay, ['100.64.0.2/32']);
      // It is a policy as the contract has it.
      const { $defs } = validators.get('NetmapResponse').schema;
      const validate = ajv.compile({ $defs, $ref: '#/$defs/CompiledPeerPolicy' });
      for (const acl of [state.acl, state.peers[0].acl]) assert.ok(validate(acl), ajv.errorsText(validate.errors));
    });
  });

  describe('a start', () => {
    beforeEach(() => p.on());

    const survivalBegan = (kind = 'people', number = 2) => {
      const grant = s().grant(number, kind);
      Object.assign(s().judge.state, { phase: 'survival', commands: false, number, grant });
      Object.assign(s().standIn.state, { standing_in: true, number, grant, list: s().list(number, []) });
    };
    const start = async (over = {}) => {
      await State.read();
      const began = Date.now();
      await StandIn.begin({ ...SHORT, ...over });
      assert.strictEqual(StandIn.isAsking(), true);
      const health = await request(p.app).get('/api/health');
      assert.notStrictEqual(health.body.code, 'asking_who_commands');
      await StandIn.opened();
      assert.strictEqual(StandIn.isAsking(), false);
      return Date.now() - began;
    };

    it('answers nobody meanwhile, and says so in a way that devices and relays wait for', async () => {
      s().judge.hangs = true;
      s().standIn.hangs = true;
      await StandIn.begin({ patienceMs: 400, pauseMs: 20 });
      for (const [method, path] of [
        ['get', '/api/nodes'],
        ['post', '/v4/control/netmap'],
        ['post', '/v4/control/relay/admission']
      ]) {
        const res = await request(p.app)[method](path).set('Authorization', `Bearer ${p.as.boss}`);
        assert.deepStrictEqual([res.status, res.body.code], [503, 'asking_who_commands'], path);
      }
      await StandIn.opened();
      assert.strictEqual((await p.call('boss', 'get', '/stand-in')).status, 200);
    });

    it('works at once when the judge says that nobody stands in, whatever the stand-in does', async () => {
      s().standIn.hangs = true;
      const took = await start({ patienceMs: 20_000 });
      assert.ok(took < 5000, `${took} ms`);
    });

    it('reads the list first when a grant runs, and lets nobody be added before', async () => {
      survivalBegan();
      s().standIn.state.list = s().list(2, [
        { n: 1, kind: 'device', id: laptop.key, devices: [laptop.key], at: s().now() }
      ]);
      const took = await start({ patienceMs: 20_000 });
      assert.ok(took < 5000, `${took} ms`);
      assert.strictEqual((await p.one("SELECT is_quarantined FROM nodes WHERE id = 'laptop'")).is_quarantined, true);
      const last = s().judge.asked.at(-1);
      assert.deepStrictEqual([last.event, last.read], ['hello', { number: 2, up_to: 1 }]);
      assert.strictEqual((await p.call('boss', 'get', '/stand-in')).body.additions_wait, false);
      await lift();
      assert.strictEqual((await p.one("SELECT is_quarantined FROM nodes WHERE id = 'laptop'")).is_quarantined, false);
    });

    it('works for the house when the stand-in is silent, but adds nobody', async () => {
      survivalBegan('network');
      s().standIn.silent = true;
      const took = await start();
      assert.ok(took < 3000, `${took} ms`);
      const add = await p.call('boss', 'post', '/users', { username: 'new' });
      assert.deepStrictEqual([add.status, add.body.code], [409, 'stand_in_waits']);
      assert.strictEqual((await p.call('boss', 'get', '/nodes')).status, 200);
      const blocked = await p.call('boss', 'post', '/nodes/nowhere/action', { action: 'quarantine' });
      assert.notStrictEqual(blocked.body.code, 'stand_in_waits', 'what closes never waits');
      s().standIn.silent = false;
      await StandIn.tick();
      assert.notStrictEqual((await p.call('boss', 'post', '/users', { username: 'new' })).body.code, 'stand_in_waits');
      // An empty list that was read lets the judge begin the return.
      assert.deepStrictEqual(s().judge.asked.at(-1).read, { number: 2, up_to: 0 });
    });

    it('takes the word of the stand-in when the judge is silent', async () => {
      survivalBegan();
      s().judge.silent = true;
      s().standIn.state.list = s().list(2, [{ n: 1, kind: 'device', id: nas.key, devices: [], at: s().now() }]);
      const took = await start({ patienceMs: 20_000 });
      assert.ok(took < 5000, `${took} ms`);
      assert.strictEqual((await p.one("SELECT is_quarantined FROM nodes WHERE id = 'nas'")).is_quarantined, true);
      await lift();
    });

    it('works at once when the judge is silent and the stand-in does not stand in', async () => {
      s().judge.silent = true;
      const took = await start({ patienceMs: 20_000 });
      assert.ok(took < 5000, `${took} ms`);
    });

    it('waits for its patience and no longer without internet, and says that nobody was heard', async () => {
      for (const how of ['silent', 'hangs']) {
        s().judge[how] = true;
        s().standIn[how] = true;
        const took = await start();
        assert.ok(took >= 600 && took < 2500, `${how}: ${took} ms`);
      }
      const page = await p.call('boss', 'get', '/stand-in');
      assert.strictEqual(page.body.asked_since_start, false);
      assert.strictEqual(page.body.additions_wait, false);
    });

    it('waits a minute at most by itself', () => {
      assert.ok(StandIn.PATIENCE_MS <= 60_000);
    });
  });
});
