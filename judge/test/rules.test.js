import test from 'node:test';
import assert from 'node:assert/strict';
import { isLost, needsTime, step } from '../src/rules.js';
import { languages, textOf } from '../src/texts.js';

const T0 = 1_800_000_000;
const HOME_KEY = 'a'.repeat(64);
const STANDIN_KEY = 'b'.repeat(64);
const SETTINGS = {
  standin_key: STANDIN_KEY,
  bot_token: '1234:abcdefghijklmnopqrstuvwxyz',
  chat: 42,
  person: 42,
  language: 'it',
  share_network: 'c'.repeat(64),
  share_people: 'd'.repeat(64),
  box_number: 1
};
const WATCH = { box_number: 1, box_at: T0, ready: true, last: 0, stopped: null };

/** A judge with a clock that only the test moves, and a Telegram that takes everything unless told otherwise. */
class Bench {
  constructor({ settings = {}, number = 0, set = true } = {}) {
    this.state = null;
    this.now = T0;
    this.counter = 0;
    this.ids = 0;
    this.telegram = true;
    this.written = [];
    this.heard = T0;
    if (set) this.setup(settings, number);
  }

  step(event) {
    const result = step(this.state, event, this.now, () => `id${++this.ids}`);
    this.state = result.state;
    if (result.answer) assert.doesNotMatch(JSON.stringify(result.answer), /klmnopqrstuvwxyz/, 'the token of the bot');
    for (const message of result.messages) {
      this.written.push(message);
      if (message.do === 'send' || message.do === 'edit') {
        const { do: what, id, revision, buttons } = message;
        const message_id = this.telegram ? (message.message_id ?? 100 + this.written.length) : null;
        this.step({ type: 'sent', do: what, id, revision, buttons: buttons.length > 0, ok: this.telegram, message_id });
      } else if (message.do === 'hook') {
        this.step({ type: 'hooked', secret: this.state.hook.secret, ok: this.telegram });
      }
    }
    return result.answer;
  }

  request(from, event, more = {}) {
    this.counter = Math.max(this.counter + 1, this.now * 1000);
    return this.step({
      type: 'request',
      from,
      event,
      counter: this.counter,
      home_key: HOME_KEY,
      url: 'https://j/t',
      ...more
    });
  }

  setup(settings = {}, number = 0, challenge = this.challenge()) {
    return this.request('home', 'setup', { number, challenge, settings: { ...SETTINGS, ...settings } });
  }

  /** What a judge without a memory gives out for the next setup. */
  challenge() {
    return isLost(this.state) ? this.request('home', 'hello', { number: 0 }).body.challenge : undefined;
  }

  hello(read = null) {
    this.heard = this.now;
    return this.request('home', 'hello', { number: 1, read }).body;
  }

  watch(more = {}) {
    return this.request('standin', 'watch', { ...WATCH, heard_home_at: this.heard, ...more }).body;
  }

  alarm() {
    this.step({ type: 'alarm' });
  }

  /** Minutes in which the stand-in asks, and home too when `home` says what it has read. */
  minutes(count, { home, standin = {} } = {}) {
    for (let i = 0; i < count; i += 1) {
      this.now += 60;
      if (home !== undefined) this.hello(home);
      if (standin) this.watch(standin);
      this.alarm();
    }
  }

  press(act, { from = 42, chat = { id: 42, type: 'private' }, id = this.button(act) } = {}) {
    this.step({
      type: 'telegram',
      update: { callback_query: { id: 'q', data: id, from: { id: from }, message: { chat } } }
    });
    return this.written.findLast((message) => message.do === 'answer');
  }

  button(act) {
    return this.state.buttons.find((button) => button.act === act)?.id;
  }

  write(text, { from = 42, chat = { id: 42, type: 'private' } } = {}) {
    this.step({ type: 'telegram', update: { message: { text, from: { id: from }, chat } } });
  }

  sent(what = 'send') {
    return this.written.filter((message) => message.do === what).map((message) => message.key);
  }

  get phase() {
    return this.state.phase;
  }

  /** Straight into survival, with a grant given. */
  survive() {
    this.minutes(5);
    assert.equal(this.phase, 'question');
    this.press('now');
    this.minutes(1);
    assert.equal(this.phase, 'survival');
    return this.state.number;
  }
}

test('setup: only in the phase home or without a state, and the greater number goes on', () => {
  const bench = new Bench();
  assert.equal(bench.state.number, 1);
  assert.equal(bench.state.grant.kind, 'home');
  assert.equal(bench.state.grant.not_after, 0);
  assert.equal(bench.setup({}, 0).body.number, 1);
  assert.equal(bench.setup({}, 7).body.number, 8);

  const number = bench.survive();
  const answer = bench.setup({}, 0);
  assert.deepEqual([answer.status, answer.body.error], [409, 'not_now']);
  assert.equal(bench.state.number, number);
});

test('setup after a loss passes over a survival that home may have missed', () => {
  assert.equal(new Bench({ number: 5 }).state.number, 7);
});

test('setup refuses what is no setting, a group, and a chat of somebody else', () => {
  const wrong = [
    { chat: -42, person: 42 },
    { person: 43 },
    { language: 'de' },
    { share_people: 'x' },
    { bot_token: 'x' }
  ];
  for (const settings of [...wrong, { standin_key: 'B'.repeat(64) }, { box_number: -1 }]) {
    const bench = new Bench({ set: false });
    assert.equal(bench.setup(settings).status, 400, JSON.stringify(settings));
    assert.equal(bench.state.phase, 'lost');
  }
});

test('without a state: home hears that everything is lost, the stand-in gets nothing, time does nothing', () => {
  const bench = new Bench({ set: false });
  const answer = bench.hello();
  assert.deepEqual([answer.phase, answer.lost, answer.commands, answer.grant], ['lost', true, false, null]);
  assert.equal(bench.request('standin', 'watch', WATCH).body.error, 'lost');
  const { state } = bench;
  bench.alarm();
  bench.write('/status');
  assert.equal(bench.state, state);
  assert.equal(needsTime(state), false);
});

test('a judge without a memory takes a setup only over the challenge that it gave out, once and for ten minutes', () => {
  const lost = new Bench({ set: false });
  for (const challenge of [null, '', false, 'x']) {
    const { status, body } = lost.setup({}, 3, challenge);
    assert.deepEqual([status, body.error, lost.state.phase], [409, 'challenge', 'lost']);
    assert.equal(body.challenge, lost.state.challenge.value);
  }
  const first = lost.challenge();
  assert.equal(lost.challenge(), first);
  lost.now += 600;
  assert.equal(lost.setup({}, 3, first).status, 409);
  const second = lost.challenge();
  assert.notEqual(second, first);
  assert.equal(lost.setup({}, 3, second).body.number, 5);

  // The whole request once more, at the same judge and at one that has lost its storage.
  assert.equal(lost.setup({}, 3, second).body.number, 5);
  lost.state = null;
  lost.ids += 1;
  assert.equal(lost.setup({}, 3, second).body.error, 'challenge');
});

test('a counter has to rise, for each of the two by itself, and the refusal says from where to go on', () => {
  const bench = new Bench();
  bench.hello();
  bench.watch();
  const { counters } = bench.state;
  const before = bench.state;
  const again = bench.request('home', 'hello', { number: 1, read: null, counter: counters.home });
  assert.deepEqual([again.status, again.body], [409, { error: 'counter', counter: counters.home }]);
  const standin = bench.request('standin', 'watch', { ...WATCH, counter: 5 });
  assert.deepEqual([standin.status, standin.body], [409, { error: 'counter', counter: counters.standin }]);
  assert.equal(bench.state, before);
});

test('a clock that was a year ahead locks nobody out', () => {
  const bench = new Bench();
  const year = (T0 + 365 * 86400) * 1000;
  assert.equal(bench.request('home', 'hello', { number: 1, read: null, counter: year }).status, 200);
  const { counter } = bench.request('home', 'hello', { number: 1, read: null, counter: T0 * 1000 }).body;
  assert.equal(counter, year);
  assert.equal(bench.request('home', 'hello', { number: 1, read: null, counter: counter + 1 }).status, 200);
  const far = bench.request('home', 'hello', { number: 1, read: null, counter: Number.MAX_SAFE_INTEGER });
  assert.deepEqual([far.status, far.body], [409, { error: 'counter_ahead', counter: year + 1, now: T0 }]);
});

test('requests that are none are refused and change nothing', () => {
  const bench = new Bench();
  const before = bench.state;
  assert.equal(bench.request('home', 'watch', WATCH).status, 400);
  assert.equal(bench.request('standin', 'hello', { number: 1 }).status, 400);
  assert.equal(bench.request('standin', 'setup', { number: 1, settings: SETTINGS }).status, 400);
  assert.equal(bench.request('home', 'hello', { number: 'x' }).status, 400);
  assert.equal(bench.request('home', 'hello', { number: 1, read: { number: 1 } }).status, 400);
  assert.equal(bench.request('standin', 'watch', { ...WATCH, ready: 'yes' }).status, 400);
  assert.equal(bench.state, before);
});

test('hello in the phase home: home commands and gets the newest grant', () => {
  const bench = new Bench();
  const { phase, commands, unread, lost, back_at: back, grant } = bench.hello();
  assert.deepEqual([phase, commands, unread, lost, back], ['home', true, null, false, null]);
  assert.deepEqual(grant, { number: 1, kind: 'home', server_key: HOME_KEY, issued_at: T0, not_after: 0 });
});

test('watch outside of survival gives no grant and no share', () => {
  const answer = new Bench().watch();
  assert.deepEqual(answer, {
    phase: 'home',
    number: 1,
    grant: null,
    share_network: null,
    share_people: null,
    stop: false,
    stop_number: null
  });
});

test('question: after five minutes, not before', () => {
  const bench = new Bench();
  bench.minutes(4);
  assert.equal(bench.phase, 'home');
  bench.minutes(1);
  assert.equal(bench.phase, 'question');
  assert.deepEqual(bench.sent(), ['question']);
  assert.deepEqual(
    bench.state.buttons.map(({ act }) => act),
    ['now', 'no']
  );
});

test('no question while the stand-in is away: one message, and a question once it is there', () => {
  const bench = new Bench();
  bench.minutes(20, { standin: null });
  assert.equal(bench.phase, 'home');
  assert.deepEqual(bench.sent(), ['away']);
  assert.equal(bench.state.buttons.length, 0);
  bench.minutes(1);
  assert.equal(bench.phase, 'question');
});

test('no question while the stand-in hears home: one message says so, but not when it only heard it a little later', () => {
  const bench = new Bench();
  bench.minutes(2);
  bench.heard = bench.now;
  bench.minutes(4);
  assert.deepEqual([bench.phase, bench.sent()], ['home', []]);
  for (let i = 0; i < 10; i += 1) {
    bench.heard = bench.now;
    bench.minutes(1);
  }
  assert.deepEqual([bench.phase, bench.sent()], ['home', ['hears']]);
  bench.hello();
  assert.deepEqual(bench.sent(), ['hears', 'home_back']);
});

test('no question while the stand-in is not ready, or holds a box that no share opens', () => {
  const bench = new Bench();
  bench.minutes(8, { standin: { ready: false } });
  assert.deepEqual([bench.phase, bench.sent()], ['home', ['unready']]);
  const other = new Bench();
  other.minutes(8, { standin: { box_number: 0 } });
  assert.deepEqual([other.phase, other.sent()], ['home', ['unready']]);
});

test('question: a hello withdraws it, its message is edited and its buttons are dead', () => {
  const bench = new Bench();
  bench.minutes(5);
  const old = bench.button('now');
  assert.equal(bench.hello().commands, true);
  assert.equal(bench.phase, 'home');
  const edit = bench.written.at(-1);
  assert.deepEqual([edit.do, edit.key, edit.buttons], ['edit', 'home_again', []]);
  assert.equal(bench.press('now', { id: old }).key, 'old_button');
  assert.equal(bench.phase, 'home');
});

test('question: a hello as the last word before the alarm wins over the five minutes, and so does a no', () => {
  const bench = new Bench();
  bench.minutes(9);
  bench.now += 60;
  bench.hello();
  assert.equal(bench.phase, 'home');
  const other = new Bench();
  other.minutes(9);
  other.now += 60;
  other.press('no');
  assert.equal(other.phase, 'home');
});

test('question: "now" leads to survival at once, twice is once', () => {
  const bench = new Bench();
  bench.minutes(5);
  const id = bench.button('now');
  assert.equal(bench.press('now').key, 'done');
  assert.deepEqual([bench.phase, bench.state.number], ['survival', 2]);
  assert.equal(bench.press('now', { id }).key, 'old_button');
  assert.deepEqual([bench.phase, bench.state.number], ['survival', 2]);
});

test('question: survival by itself five minutes after it was shown', () => {
  const bench = new Bench();
  bench.minutes(9);
  assert.equal(bench.phase, 'question');
  bench.minutes(1);
  assert.equal(bench.phase, 'survival');
});

test('question: the five minutes also run when Telegram would not take it, but only from the first try on', () => {
  const bench = new Bench();
  bench.telegram = false;
  bench.minutes(10);
  assert.equal(bench.phase, 'survival');

  const crashed = new Bench();
  crashed.minutes(4);
  crashed.now += 60;
  const asked = step(crashed.state, { type: 'alarm' }, crashed.now, () => 'x');
  assert.equal(asked.state.phase, 'question');
  const later = step(asked.state, { type: 'alarm' }, crashed.now + 80, () => 'x');
  assert.equal(later.messages[0].key, 'question');
  assert.equal(later.state.question_at, null);
});

test('question: withdrawn when the stand-in goes away or hears home', () => {
  const bench = new Bench();
  bench.minutes(5);
  bench.minutes(3, { standin: null });
  assert.equal(bench.phase, 'home');
  assert.ok(bench.sent('edit').includes('withdrawn'));
  assert.ok(bench.sent().includes('away'));
  const other = new Bench();
  other.minutes(5);
  other.heard = other.now;
  other.minutes(1);
  assert.equal(other.phase, 'home');
});

test('"no" holds until home was heard', () => {
  const bench = new Bench();
  bench.minutes(5);
  bench.press('no');
  bench.minutes(600);
  assert.deepEqual([bench.phase, bench.state.declined, bench.sent()], ['home', true, ['question']]);
  bench.hello();
  bench.minutes(5);
  assert.equal(bench.phase, 'question');
});

test('"no" holds until /survival or /sopravvivenza is written: a new question with its own five minutes', () => {
  for (const command of ['/survival', '/sopravvivenza', '/Survival@some_bot']) {
    const bench = new Bench();
    bench.minutes(5);
    bench.press('no');
    bench.minutes(30);
    bench.write(command, { from: 43 });
    bench.write(command, { chat: { id: -1, type: 'group' } });
    assert.equal(bench.phase, 'home');
    bench.write(command);
    assert.equal(bench.phase, 'question');
    bench.minutes(4);
    assert.equal(bench.phase, 'question');
    bench.minutes(1);
    assert.equal(bench.phase, 'survival');
  }
});

test('/survival works once a minute, and never while home is heard', () => {
  const bench = new Bench();
  bench.write('/survival');
  assert.deepEqual([bench.phase, bench.sent()], ['home', ['status']]);
  bench.write('/survival');
  assert.deepEqual(bench.sent(), ['status']);
});

test('survival: the number rises by one and the grant is of kind network for one hour, renewed with each request', () => {
  const bench = new Bench();
  bench.minutes(5);
  bench.press('now');
  bench.now += 60;
  const first = bench.watch();
  assert.deepEqual(first.grant, {
    number: 2,
    kind: 'network',
    server_key: STANDIN_KEY,
    issued_at: bench.now,
    not_after: bench.now + 3600
  });
  assert.deepEqual([first.share_network, first.share_people, first.stop], [SETTINGS.share_network, null, false]);
  bench.now += 60;
  const second = bench.watch();
  assert.deepEqual([second.grant.number, second.grant.not_after], [2, bench.now + 3600]);
});

test('survival: the tap that opens the second box keeps the number', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.press('people');
  assert.deepEqual(
    bench.state.buttons.map(({ act }) => act),
    ['stop']
  );
  const { grant, share_network: network, share_people: people } = bench.watch();
  assert.deepEqual([grant.number, grant.kind], [number, 'people']);
  assert.deepEqual([network, people], [SETTINGS.share_network, SETTINGS.share_people]);
});

test('survival: stopped with home away, nobody commands and nobody is asked', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.press('stop');
  assert.equal(bench.phase, 'closing');
  const answer = bench.watch();
  assert.deepEqual([answer.grant, answer.share_network, answer.stop, answer.stop_number], [null, null, true, number]);
  bench.watch({ stopped: number });
  assert.deepEqual([bench.phase, bench.state.number, bench.state.grant.kind], ['home', number + 1, 'home']);
  assert.equal(bench.sent().at(-1), 'nobody');
  bench.minutes(100, { standin: { stopped: number } });
  assert.deepEqual([bench.phase, bench.state.declined], ['home', true]);
  assert.equal(bench.hello().unread, number);
  assert.equal(bench.hello({ number, up_to: 0 }).unread, null);
});

test('survival: stopped with home away, the message says that the blocking codes still count, if any could be used', () => {
  for (const people of [false, true]) {
    const bench = new Bench();
    const number = bench.survive();
    if (people) bench.press('people');
    bench.watch();
    bench.press('stop');
    bench.watch({ stopped: number });
    const { key, params } = bench.written.findLast((message) => message.do === 'send');
    assert.deepEqual([key, params.codes], ['nobody', people]);
    assert.equal(/codici di blocco/.test(textOf('it', key, params, T0)), people);
    assert.equal(/blocking codes/.test(textOf('en', key, params, T0)), people);
  }
});

test('return: only when home has read the whole list', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.press('people');
  bench.minutes(1, { standin: { last: 2 } });
  for (const read of [null, { number, up_to: 1 }, { number: number - 1, up_to: 9 }]) {
    bench.now += 60;
    assert.equal(bench.hello(read).phase, 'survival');
    bench.watch({ last: 2 });
  }
  const answer = bench.hello({ number, up_to: 2 });
  assert.deepEqual([answer.phase, answer.commands, answer.back_at], ['return', false, bench.now + 300]);
  assert.equal(bench.watch({ last: 2 }).grant.number, number);
});

test('return: an empty list has up_to 0', () => {
  const bench = new Bench();
  const number = bench.survive();
  assert.equal(bench.hello({ number, up_to: 0 }).phase, 'return');
});

test('return: a list of the survival before does not count as the one of this', () => {
  const bench = new Bench();
  bench.minutes(5);
  bench.press('now');
  bench.now += 60;
  bench.watch({ last: 9 });
  assert.equal(bench.state.last, 0);
});

test('return: five calm minutes, then the stand-in stops and home commands', () => {
  const bench = new Bench();
  const number = bench.survive();
  const read = { number, up_to: 0 };
  bench.hello(read);
  bench.minutes(4, { home: read });
  assert.equal(bench.phase, 'return');
  bench.minutes(1, { home: read });
  assert.equal(bench.phase, 'closing');
  assert.equal(bench.hello(read).commands, false);
  bench.watch({ stopped: number });
  const answer = bench.hello(read);
  assert.deepEqual([answer.phase, answer.commands, answer.unread, answer.number], ['home', true, null, number + 1]);
  assert.deepEqual([answer.grant.kind, answer.grant.not_after], ['home', 0]);
  assert.equal(bench.sent().at(-1), 'home');
});

function comeBack(bench) {
  const number = bench.survive();
  const read = { number, up_to: 0 };
  bench.hello(read);
  const { calm } = bench.state;
  bench.press('back');
  bench.watch({ stopped: number });
  assert.equal(bench.phase, 'home');
  return calm;
}

test('return: thirty minutes after two returns within six hours, and five again later', () => {
  const bench = new Bench();
  assert.deepEqual([comeBack(bench), comeBack(bench), comeBack(bench)], [300, 300, 1800]);
  bench.minutes(361, { home: null });
  assert.equal(comeBack(bench), 300);
});

test('return: thirty minutes outlast a button, so it is made anew before it ends', () => {
  const bench = new Bench();
  comeBack(bench);
  comeBack(bench);
  const number = bench.survive();
  const read = { number, up_to: 0 };
  bench.hello(read);
  const old = bench.button('stay');
  bench.minutes(20, { home: read });
  assert.notEqual(bench.button('stay'), old);
  assert.equal(bench.press('stay', { id: old }).key, 'old_button');
  assert.equal(bench.phase, 'return');
});

test('return: a gap of more than 150 seconds between two hellos goes back to survival', () => {
  const bench = new Bench();
  const number = bench.survive();
  const read = { number, up_to: 0 };
  bench.hello(read);
  bench.now += 140;
  bench.watch();
  assert.equal(bench.hello(read).phase, 'return');
  bench.now += 80;
  bench.watch();
  bench.now += 80;
  assert.equal(bench.hello(read).phase, 'survival');
  bench.now += 60;
  assert.equal(bench.hello(read).back_at, bench.now + 300);
  bench.minutes(3);
  assert.equal(bench.phase, 'survival');
  assert.equal(bench.state.number, number);
});

test('return: "stay" keeps the stand-in, and home asks again after 24 hours', () => {
  const bench = new Bench();
  const number = bench.survive();
  const read = { number, up_to: 0 };
  bench.hello(read);
  bench.press('stay');
  bench.minutes(1439, { home: read });
  assert.equal(bench.phase, 'survival');
  bench.minutes(2, { home: read });
  assert.equal(bench.phase, 'return');
});

test('closing: home has to read what came at the very end', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.press('people');
  bench.hello({ number, up_to: 0 });
  bench.press('back');
  bench.watch({ stopped: number, last: 1 });
  assert.equal(bench.hello({ number, up_to: 0 }).phase, 'closing');
  const answer = bench.hello({ number, up_to: 1 });
  assert.deepEqual([answer.phase, answer.unread], ['home', null]);
});

test('closing with a silent stand-in: home commands once the last grant has ended, and the list stays marked', () => {
  const bench = new Bench();
  const number = bench.survive();
  const { not_after: end } = bench.state.grant;
  const read = { number, up_to: 0 };
  bench.hello(read);
  bench.press('back');
  while (bench.now + 60 < end + 30) bench.minutes(1, { home: read, standin: null });
  assert.equal(bench.phase, 'closing');
  bench.minutes(1, { home: read, standin: null });
  assert.equal(bench.phase, 'home');
  assert.equal(bench.sent().at(-1), 'home_unread');
  assert.equal(bench.hello(read).unread, number);

  assert.equal(bench.watch({ last: 3 }).stop_number, number);
  assert.equal(bench.watch({ last: 3, stopped: number }).stop, false);
  assert.equal(bench.hello(read).unread, number);
  assert.equal(bench.hello({ number, up_to: 3 }).unread, null);
});

test('the mark goes as well when home has seen that the stand-in had closed the list', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.minutes(70, { home: null, standin: null });
  assert.deepEqual([bench.phase, bench.hello().unread], ['home', number]);
  assert.equal(bench.hello({ number, up_to: 0 }).unread, number);
  assert.equal(bench.hello({ number, up_to: 0, stopped: true }).unread, null);
});

test('home hears in every phase which list it has not read, also of one without an end', () => {
  const bench = new Bench();
  assert.equal(bench.hello().oldest_unread, null);
  const first = bench.survive();
  assert.equal(bench.hello().oldest_unread, null);
  bench.minutes(70, { home: null, standin: null });
  assert.equal(bench.phase, 'home');
  const hello = bench.hello();
  assert.deepEqual([hello.unread, hello.oldest_unread], [first, first]);
  const second = bench.survive();
  const answer = bench.hello();
  assert.deepEqual([bench.phase, answer.unread, answer.oldest_unread], ['survival', null, first]);
  bench.hello({ number: first, up_to: 0, stopped: true });
  assert.equal(bench.hello({ number: second, up_to: 0 }).oldest_unread, null);
});

test('another stand-in is not asked to close the list of the one before', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.minutes(70, { home: null, standin: null });
  bench.setup({ standin_key: 'e'.repeat(64) });
  assert.equal(bench.watch().stop, false);
  assert.equal(bench.hello().unread, number);
});

test('survival with a stand-in that is gone: said once, and home commands when its last grant has ended', () => {
  const bench = new Bench();
  bench.survive();
  bench.minutes(30, { home: null, standin: null });
  assert.equal(bench.phase, 'survival');
  assert.equal(bench.sent().filter((key) => key === 'standin_lost').length, 1);
  bench.minutes(35, { home: null, standin: null });
  assert.equal(bench.phase, 'home');
});

test('the judge itself was away: nobody was silent, and the question starts its time anew', () => {
  const bench = new Bench();
  bench.now += 3600;
  bench.alarm();
  assert.equal(bench.phase, 'home');
  bench.minutes(4);
  assert.deepEqual([bench.phase, bench.sent()], ['home', []]);
  bench.minutes(1);
  assert.equal(bench.phase, 'question');

  bench.minutes(4);
  bench.now += 200;
  bench.watch();
  bench.minutes(4);
  assert.equal(bench.phase, 'question');
  bench.minutes(1);
  assert.equal(bench.phase, 'survival');
});

test('the judge itself was away during the calm minutes: they start anew', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.hello({ number, up_to: 0 });
  bench.now += 1000;
  bench.alarm();
  assert.equal(bench.phase, 'return');
  assert.equal(bench.hello({ number, up_to: 0 }).back_at, bench.now + 300);
});

test('a button: one use, 15 minutes at most, only from the bound person in the private chat', () => {
  const bench = new Bench();
  bench.survive();
  const before = bench.written.length;
  bench.press('stop', { from: 43 });
  bench.press('stop', { chat: { id: 42, type: 'group' } });
  bench.press('stop', { chat: { id: 43, type: 'private' } });
  assert.deepEqual([bench.phase, bench.written.length], ['survival', before]);
  const { until, id } = bench.state.buttons[0];
  assert.ok(until <= bench.now + 900);
  bench.minutes(15);
  assert.equal(bench.state.buttons.length, 0);
  assert.equal(bench.press('people', { id }).key, 'old_button');
  bench.write('/status');
  assert.equal(bench.state.buttons.length, 2);
  bench.press('people');
  assert.equal(bench.state.kind, 'people');
});

test('/status brings the question again without giving it more time, and the older one is dead', () => {
  const bench = new Bench();
  bench.minutes(8);
  const id = bench.button('no');
  bench.write('/status');
  assert.equal(bench.press('no', { id }).key, 'old_button');
  bench.minutes(2);
  assert.equal(bench.phase, 'survival');
});

test('a clock that goes back does not count', () => {
  const bench = new Bench();
  bench.minutes(4);
  bench.now -= 3000;
  bench.watch();
  assert.equal(bench.state.time, T0 + 240);
});

test('Telegram away: tried again each minute, and only what is still true', () => {
  const bench = new Bench();
  bench.telegram = false;
  bench.minutes(8);
  assert.ok(bench.sent().filter((key) => key === 'question').length >= 4);
  bench.minutes(3);
  bench.written = [];
  bench.telegram = true;
  bench.minutes(3);
  assert.deepEqual(bench.sent(), ['survival']);
});

test('a question that arrives after home was heard loses its buttons', () => {
  const bench = new Bench();
  bench.minutes(4);
  bench.now += 60;
  bench.watch();
  const late = step(bench.state, { type: 'alarm' }, bench.now, () => 'x');
  const { state } = late.messages.length ? late : bench;
  bench.state = state;
  const { id } = bench.state.message ?? {};
  bench.hello();
  bench.step({ type: 'sent', do: 'send', id, revision: 0, buttons: true, ok: true, message_id: 9 });
  const edit = bench.written.at(-1);
  assert.equal(edit.do, 'edit');
  assert.deepEqual(edit.buttons, []);
});

test('new shares: the box of before opens with those of before, until the new one is there', () => {
  const bench = new Bench();
  bench.setup({ share_network: 'e'.repeat(64), box_number: 5 });
  bench.minutes(5, { standin: { box_number: 4 } });
  bench.press('now');
  assert.equal(bench.watch({ box_number: 4 }).share_network, SETTINGS.share_network);
  assert.equal(bench.watch({ box_number: 5 }).share_network, 'e'.repeat(64));
  assert.equal(bench.state.shares.length, 1);
});

test('the webhook is set again only for another bot, and taken from the old one', () => {
  const bench = new Bench();
  const hooks = () =>
    bench.written.filter((message) => message.do === 'hook' || message.do === 'unhook').map((m) => m.do);
  bench.setup({ language: 'en' });
  assert.deepEqual(hooks(), ['hook']);
  bench.setup({ bot_token: '99:abcdefghijklmnopqrstuvwxyz' });
  assert.deepEqual(hooks(), ['hook', 'unhook', 'hook']);
});

test('off: token, chat, shares and messages are gone, nobody is asked any more, and a new setup works', () => {
  const bench = new Bench();
  bench.minutes(5);
  assert.equal(bench.phase, 'question');
  const { counters } = bench.state;
  bench.written = [];
  const answer = bench.request('home', 'off', { number: 1 });
  assert.deepEqual([answer.status, answer.body.phase, answer.body.commands], [200, 'home', true]);
  assert.deepEqual(
    bench.written.map((message) => message.do),
    ['unhook']
  );
  const { state } = bench;
  assert.deepEqual(state.settings, { standin_key: STANDIN_KEY });
  assert.deepEqual([state.shares, state.outbox, state.message, state.hook], [[], [], null, null]);
  assert.ok(state.counters.home > counters.home);
  assert.equal(needsTime(state), true);
  bench.step({ type: 'hooked', old: state.old_hooks[0].id, ok: true });
  assert.doesNotMatch(JSON.stringify(bench.state), /klmnopqrstuvwxyz|cccc|dddd|"42"/);
  assert.equal(needsTime(bench.state), false);

  bench.minutes(60);
  bench.write('/survival');
  assert.deepEqual([bench.phase, bench.sent()], ['home', []]);
  assert.equal(bench.watch().grant, null);
  assert.equal(bench.request('home', 'off', { number: 1 }).status, 200);

  assert.equal(bench.setup().status, 200);
  bench.minutes(5);
  assert.equal(bench.phase, 'question');
});

test('off: the token goes after a day also when Telegram never answers', () => {
  const bench = new Bench();
  bench.request('home', 'off', { number: 1 });
  bench.minutes(1439);
  assert.equal(bench.state.old_hooks.length, 1);
  assert.ok(bench.written.filter((message) => message.do === 'unhook').length > 1000);
  bench.minutes(1);
  assert.equal(bench.state.old_hooks.length, 0);
});

test('off: a message that was under way leaves nothing behind', () => {
  const bench = new Bench();
  bench.minutes(5);
  const { id } = bench.state.message;
  bench.request('home', 'off', { number: 1 });
  bench.step({ type: 'sent', do: 'send', id, revision: 0, buttons: true, ok: true, message_id: 9 });
  assert.deepEqual(bench.state.outbox, []);
});

test('off is refused while the stand-in may stand in', () => {
  const bench = new Bench();
  const number = bench.survive();
  const refused = () => {
    const { status, body } = bench.request('home', 'off', { number: 1 });
    assert.deepEqual([status, body], [409, { error: 'not_now', phase: bench.phase }]);
  };
  refused();
  bench.hello({ number, up_to: 0 });
  assert.equal(bench.phase, 'return');
  refused();
  bench.press('back');
  assert.equal(bench.phase, 'closing');
  refused();
});

test('the same bot after off: its old webhook is not taken away any more, and set again if that was under way', () => {
  const bench = new Bench();
  bench.request('home', 'off', { number: 1 });
  const [{ id }] = bench.state.old_hooks;
  bench.setup();
  assert.deepEqual([bench.state.old_hooks, bench.state.hook.done], [[], true]);
  bench.step({ type: 'hooked', old: id, ok: true });
  assert.equal(bench.state.hook.done, false);
  bench.minutes(1);
  assert.equal(bench.state.hook.done, true);
});

test('the button to turn it off is there in return as well', () => {
  const bench = new Bench();
  const number = bench.survive();
  bench.hello({ number, up_to: 0 });
  assert.deepEqual(
    bench.state.buttons.map(({ act }) => act),
    ['back', 'stay', 'stop']
  );
  bench.press('stop');
  assert.equal(bench.phase, 'closing');
});

test('a stand-in that lies about its last entry keeps home out until somebody turns it off, and an hour at most', () => {
  const bench = new Bench();
  const number = bench.survive();
  const read = { number, up_to: 5 };
  bench.watch({ last: 1e6 });
  const lies = [1e6, 1e6 + 1, 7, 2 ** 40];
  const minute = (i) => bench.minutes(1, { home: read, standin: { last: lies[i % lies.length] } });
  for (let i = 0; i < 29; i += 1) minute(i);
  assert.ok(!bench.sent().includes('unread'));
  minute(29);
  minute(30);
  assert.deepEqual([bench.phase, bench.sent().filter((key) => key === 'unread').length], ['survival', 1]);
  assert.deepEqual(
    bench.state.buttons.map(({ act }) => act),
    ['stop']
  );
  for (let i = 0; i < 90; i += 1) minute(i);
  assert.equal(bench.sent().filter((key) => key === 'unread').length, 1);

  bench.write('/status');
  const end = bench.state.grant.not_after;
  bench.press('stop');
  while (bench.phase !== 'home') {
    minute(bench.now);
    assert.equal(bench.state.grant.kind === 'home' || bench.state.grant.not_after === end, true);
  }
  assert.ok(bench.now <= end + 90);
  const answer = bench.hello(read);
  assert.deepEqual([answer.commands, answer.unread], [true, number]);
  assert.equal(bench.hello({ ...read, stopped: true }).unread, null);
});

test('home that comes and goes is not told after thirty minutes that its list cannot be read', () => {
  const bench = new Bench();
  bench.survive();
  for (let i = 0; i < 4; i += 1) {
    bench.minutes(20, { home: null });
    bench.minutes(4);
  }
  assert.ok(!bench.sent().includes('unread'));
});

test('texts: the same keys in both languages, no link, no dash as punctuation, and the question tells the age and the power', () => {
  assert.deepEqual(Object.keys(languages.it), Object.keys(languages.en));
  assert.deepEqual(Object.keys(languages.it.buttons), Object.keys(languages.en.buttons));
  const params = {
    left: 300,
    box_at: T0 - 180,
    home_at: T0 - 600,
    standin_at: null,
    kind: 'people',
    why: 'stay',
    quiet: true
  };
  for (const language of ['it', 'en']) {
    for (const key of Object.keys(languages[language])) {
      if (key === 'since' || key === 'buttons') continue;
      const text = textOf(language, key, { ...params, phase: 'home', declined: true, unread: true, codes: true }, T0);
      assert.doesNotMatch(text, /https?:|www\.|\s[-–—]\s|–|—|undefined|NaN/, key);
    }
  }
  assert.match(
    textOf('it', 'question', params, T0),
    /alimentazione[^]*3 minuti fa[^]*modalità sopravvivenza[^]*5 minuti/
  );
  assert.match(textOf('en', 'question', params, T0), /its power[^]*3 minutes ago[^]*survival mode[^]*5 minutes/);
});
