/**
 * Tries every order of faults on the real rules.js, breadth first, with a small model of everything around it: home, the
 * stand-in, the three lines between them, and whoever taps on Telegram.
 *
 * Coarse on purpose: a round lasts 100 or 150 seconds, so one lost round is nothing or a gap. The long times are shortened (see
 * SHORT), and a list holds at most one entry. A search ends after one survival. The one that starts `later` begins with a first
 * survival behind it, whose list nobody could read yet. The time after which home complains about a list that it cannot read is
 * not in the print of a world: it changes a message, not who commands.
 */
import { readFileSync } from 'node:fs';

const SHORT = [
  ['const DAY = 86400;', 'const DAY = 450;'],
  ['export const GRANT = HOUR;', 'export const GRANT = 450;'],
  ['export const LONG_CALM = 30 * MINUTE;', 'export const LONG_CALM = 10 * MINUTE;'],
  ['s.returns.length >= 2', 's.returns.length >= 1']
];
/** The same steps for a stand-in that belongs to somebody else: what it says of its list is a lie, and it never stops. */
const LIES = [0, 1000];
/**
 * The general copy would take nine tenths of the time. This one copies only what the rules change in place; orders.test.js checks
 * that both lead to the same.
 */
const QUICK = [
  'const state = structuredClone(before);',
  `const copies = (list) => list.map((one) => ({ ...one }));
  const state = isLost(before) ? before : {
    ...before,
    counters: { ...before.counters },
    commands_at: { ...before.commands_at },
    standin: { ...before.standin },
    told: [...before.told],
    old_hooks: copies(before.old_hooks),
    returns: [...before.returns],
    unread: copies(before.unread),
    buttons: copies(before.buttons),
    outbox: copies(before.outbox),
    message: before.message && { ...before.message }
  };`
];
const source = readFileSync(new URL('../src/rules.js', import.meta.url), 'utf8');

/** The rules as they are, with the long times shortened, and with some lines changed for the counter-test. */
export async function loadRules(changes = [], { quick = true } = {}) {
  let text = source;
  for (const [from, to] of [...SHORT, ...(quick ? [QUICK] : []), ...changes]) {
    if (text.split(from).length !== 2) throw new Error(`not exactly once in rules.js: ${from}`);
    text = text.replace(from, () => to);
  }
  return import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
}

const key = (digit) => digit.repeat(64);
const START = 1_800_000_000;

/** The judge's state is left out: step never changes the one it is given. */
const copy = (w) => ({
  ...w,
  home: { ...w.home, has: { ...w.home.has } },
  standin: { ...w.standin, lists: { ...w.standin.lists } },
  seen: { ...w.seen }
});

class Broken extends Error {}
const must = (holds, what) => {
  if (!holds) throw new Broken(what);
};

function world(rules, { round: seconds, later, lying }) {
  let made = 0;
  const random = () => `b${++made}`;

  /** One event at the judge, and Telegram's answers to what it sends. */
  function judge(w, event) {
    const wasPhase = w.judge.phase;
    const { state, answer, messages } = rules.step(w.judge, event, w.now, random);
    must(!answer || answer.status === 200, `refused: ${JSON.stringify(answer?.body)}`);
    w.judge = state;
    check(w, wasPhase);
    for (const message of messages) {
      if (message.do !== 'send' && message.do !== 'edit') continue;
      w.wrote = true;
      if (message.key === 'question' && message.do === 'send') w.seen.asked_at ??= w.now;
      const { do: what, id, revision } = message;
      const went = {
        type: 'sent',
        do: what,
        id,
        revision,
        buttons: message.buttons.length > 0,
        ok: w.telegram,
        gone: false
      };
      judge(w, { ...went, message_id: w.telegram ? 7 : null });
    }
    return answer?.body;
  }

  /** What must hold after every single step. */
  function check(w, wasPhase) {
    const { judge: j, seen, standin, home } = w;
    if (j.phase !== 'question' && j.phase !== 'survival') seen.asked_at = null;
    if (j.phase === 'question' && wasPhase === 'home') {
      must(seen.silence >= 300, 'a question for a silence in which the judge itself was away');
      must(w.now - j.standin.heard_home_at >= 300, 'a question while the stand-in hears home');
    }
    if (j.phase === 'survival' && (wasPhase === 'home' || wasPhase === 'question')) {
      must(!seen.no, 'survival after a no');
      must(
        seen.now || (seen.asked_at !== null && w.now - seen.asked_at >= 300),
        'survival before the five minutes were over'
      );
      must(w.now - seen.home_commands_at >= 300, 'survival while home may still count itself in command');
    }
    if (j.phase === 'home') {
      seen.people = false;
      must(!standinMayStand(w), 'home while a grant of the stand-in runs');
      // What a liar keeps to itself nobody can miss.
      for (const [number, last] of lying ? [] : Object.entries(standin.lists)) {
        const read = (home.has[number] ?? 0) >= last;
        must(
          read || j.unread.some((list) => list.number === Number(number)),
          'home without the list, and nothing says so'
        );
      }
    }
  }

  /** By what the judge ever gave away, arrived or not. */
  const standinMayStand = ({ seen, now }) => seen.lent !== null && now < seen.lent.not_after;

  function homeMeetsStandin(w) {
    w.standin.heard_home_at = w.now;
    // It reads the lists that it was told about, and the newest.
    const wanted = w.standin.lists[w.home.unread] === undefined ? w.standin.number : w.home.unread;
    w.home.read = null;
    if (wanted && w.standin.lists[wanted] !== undefined) {
      w.home.has[wanted] = w.standin.lists[wanted];
      w.home.read = { number: wanted, up_to: w.standin.lists[wanted] };
    }
  }

  function homeSaysHello(w) {
    w.seen.no = false;
    w.seen.asked_at = null;
    w.seen.silence = 0;
    w.counter += 1;
    const request = { type: 'request', from: 'home', event: 'hello', counter: w.counter };
    const body = judge(w, { ...request, number: 1, read: w.home.read });
    w.home.unread = body.unread;
    w.home.commands = body.commands;
    if (body.commands) w.seen.home_commands_at = w.now;
  }

  function standinWatches(w, answerArrives, lie) {
    const { standin } = w;
    w.counter += 1;
    const body = judge(w, {
      type: 'request',
      from: 'standin',
      event: 'watch',
      counter: w.counter,
      heard_home_at: standin.heard_home_at,
      box_number: 1,
      box_at: START,
      ready: true,
      last: lie ?? standin.lists[standin.stopped ?? standin.number] ?? 0,
      stopped: standin.stopped
    });
    if (body.grant) {
      must(body.grant.number !== standin.stopped, 'a grant for a survival that was already handed over');
      w.seen.lent = { number: body.grant.number, not_after: body.grant.not_after };
    }
    must(!body.share_people || w.seen.people, 'the people box without a tap');
    if (!answerArrives) return;
    if (body.stop && lying) return;
    if (body.stop) {
      // Also for a grant that never arrived: then the list is empty.
      standin.stopped = body.stop_number;
      standin.lists[body.stop_number] ??= 0;
      if (w.seen.lent?.number === body.stop_number) w.seen.lent = null;
    } else if (body.grant) {
      if (body.grant.number !== standin.number) {
        standin.number = body.grant.number;
        standin.stopped = null;
        standin.lists[standin.number] = 0;
      }
      standin.kind = body.grant.kind;
    }
  }

  const standing = (w) => standinMayStand(w) && w.standin.number === w.seen.lent.number;

  function round(before, { away = false, home, standin, telegram, lie = null }) {
    const w = copy(before);
    w.telegram = telegram;
    w.wrote = false;
    w.now += away ? 2 * seconds : seconds;
    // How long home was silent while the judge could have heard it.
    w.seen.silence = away ? 0 : w.seen.silence + seconds;
    if (home.meets) homeMeetsStandin(w);
    if (home.says) homeSaysHello(w);
    if (standin) standinWatches(w, standin === 'heard', lie);
    judge(w, { type: 'alarm' });
    return w;
  }

  const HOME = [
    { name: 'home off', meets: false, says: false },
    { name: 'home hears the judge only', meets: false, says: true },
    { name: 'home hears Oracle only', meets: true, says: false },
    { name: 'home hears both', meets: true, says: true }
  ];
  const STANDIN = [null, 'lost', 'heard'];

  function press(before, button) {
    const w = copy(before);
    w.telegram = true;
    if (button.act === 'now') w.seen.now = true;
    if (button.act === 'people') w.seen.people = true;
    if (button.act === 'no' || button.act === 'stop') w.seen.no = true;
    const chat = { id: 5, type: 'private' };
    judge(w, {
      type: 'telegram',
      update: { callback_query: { id: '1', data: button.id, from: { id: 5 }, message: { chat } } }
    });
    w.seen.now = false;
    return w;
  }

  function write(before, text) {
    const w = copy(before);
    w.telegram = true;
    const chat = { id: 5, type: 'private' };
    if (text === '/survival') w.seen.no = false;
    judge(w, { type: 'telegram', update: { message: { text, chat, from: { id: 5 } } } });
    return w;
  }

  function* next(w) {
    for (const home of HOME) {
      for (const standin of STANDIN) {
        for (const lie of lying && standin ? LIES : [null]) {
          const how = `${home.name}, Oracle's request ${standin ?? 'does not arrive'}${lie === null ? '' : `, last ${lie}`}`;
          const after = round(w, { home, standin, telegram: true, lie });
          yield [how, after];
          if (after.wrote) yield [`${how}, Telegram away`, round(w, { home, standin, telegram: false, lie })];
        }
      }
    }
    yield ['the judge is away', round(w, { away: true, home: HOME[0], standin: null, telegram: true })];
    yield ['the judge is away, then home', round(w, { away: true, home: HOME[1], standin: null, telegram: true })];
    for (const button of w.judge.buttons) yield [`tap: ${button.act}`, press(w, button)];
    if (w.judge.declined) yield ['/survival', write(w, '/survival')];
    if (standing(w) && w.standin.kind === 'people' && w.standin.lists[w.standin.number] === 0) {
      const blocked = copy(w);
      blocked.standin.lists[w.standin.number] = 1;
      yield ['Oracle blocks a device', blocked];
    }
  }

  const ofHome = { type: 'request', from: 'home', number: 0 };
  const empty = rules.step(null, { ...ofHome, event: 'hello', counter: 1 }, START, random);
  const first = rules.step(
    empty.state,
    {
      ...ofHome,
      event: 'setup',
      counter: 1,
      challenge: empty.answer.body.challenge,
      home_key: key('a'),
      url: 'https://judge.example/v1/telegram',
      settings: {
        standin_key: key('b'),
        bot_token: '1:aaaaaaaaaaaaaaaaaaaaaaaa',
        chat: '5',
        person: '5',
        language: 'en',
        share_network: key('c'),
        share_people: key('d'),
        box_number: 1
      }
    },
    START,
    random
  ).state;
  const fresh = {
    now: START,
    counter: 1,
    telegram: true,
    wrote: false,
    judge: first,
    home: { read: null, unread: null, commands: true, has: {} },
    standin: { number: 0, kind: null, stopped: null, heard_home_at: START, lists: {} },
    seen: { no: false, now: false, people: false, asked_at: null, home_commands_at: START, silence: 0, lent: null }
  };
  const healed = { home: HOME[3], standin: 'heard', telegram: true };
  const heal = (w) => round(lying ? turnOff(w) : w, { ...healed, lie: lying ? LIES.at(-1) : null });

  /** What somebody does who wants home back: presses the button, and writes for a new one when it has ended. */
  function turnOff(w) {
    const button = () => w.judge.buttons.find(({ act }) => act === 'stop');
    if (!button() && w.judge.phase === 'survival') w = write(w, '/status');
    return button() ? press(w, button()) : w;
  }

  return { start: later ? afterFirstSurvival(fresh) : fresh, next, heal };

  function afterFirstSurvival(w) {
    const until = (phase, home, standin) => {
      while (w.judge.phase !== phase) w = round(w, { home, standin, telegram: true });
    };
    until('question', HOME[0], 'heard');
    w = press(w, w.judge.buttons[0]);
    w = press(w, w.judge.buttons[0]);
    w = round(w, { home: HOME[0], standin: 'heard', telegram: true });
    w.standin.lists[w.standin.number] = 1;
    until('home', HOME[1], null);
    return w;
  }
}

/** Two worlds with the same print go on in the same way. Times count by their age, and only as far as a rule looks. */
function printOf(w) {
  const { judge: j, home, standin, seen, now } = w;
  const age = (at, most) => (at === null ? '' : Math.min(now - at, most));
  const left = (at) => (at ? Math.max(at - now, -100) : '');
  return [
    j.phase,
    j.number,
    j.declined ? 1 : 0,
    j.kind,
    j.last,
    j.stopped ? 1 : 0,
    age(j.home_at, 300),
    age(j.anew_at, 300),
    age(j.standin.at, 400),
    age(j.standin.heard_home_at, 300),
    age(j.question_at, 300),
    age(j.return_at, j.calm),
    j.return_at === null ? '' : j.calm,
    Math.min(j.returns.length, 2),
    left(j.stay_until),
    j.read ? `${j.read.number}.${j.read.up_to}` : '',
    j.unread.map((list) => `${list.number}.${list.last}.${list.final}`),
    j.grant.number,
    left(j.grant.not_after),
    j.buttons.map(({ act }) => act),
    home.read ? `${home.read.number}.${home.read.up_to}` : '',
    home.unread,
    Object.entries(home.has),
    standin.number,
    standin.kind,
    standin.stopped,
    age(standin.heard_home_at, 300),
    Object.entries(standin.lists),
    seen.no ? 1 : 0,
    seen.people ? 1 : 0,
    age(seen.asked_at, 300),
    age(seen.home_commands_at, 300),
    Math.min(seen.silence, 300),
    seen.lent ? `${seen.lent.number}.${left(seen.lent.not_after)}` : ''
  ].join('|');
}

/**
 * `most` bounds the number of worlds. Gives { worlds, whole, longest } or, at the first thing that must not be,
 * { broken, how }: what, and the way there.
 */
export function search(rules, { round = 150, later = false, lying = false, most = Infinity } = {}) {
  const { start, next, heal } = world(rules, { round, later, lying });
  // The list of a liar may stay marked for ever, but not keep home out.
  const settled = (w) => w.judge.phase === 'home' && w.home.commands && (lying || !w.judge.unread.length);
  const lastNumber = start.judge.number + 2;
  const from = new Map([[printOf(start), null]]);
  let layer = [start];
  const wayTo = (print) => {
    const way = [];
    for (let at = from.get(print); at; at = from.get(at.print)) way.unshift(at.how);
    return way;
  };
  const roundsHome = new Map();
  let longest = 0;

  /** With every line healed and nobody tapping, home has to command again, and to have read everything. */
  function wayHome(w, print) {
    const trail = [];
    let at = w;
    let mark = print;
    while (!roundsHome.has(mark)) {
      if (settled(at)) {
        roundsHome.set(mark, 0);
        break;
      }
      if (trail.length > 60) throw new Broken('home never commands again');
      trail.push(mark);
      at = heal(at);
      mark = printOf(at);
    }
    let rounds = roundsHome.get(mark);
    for (const passed of trail.reverse()) roundsHome.set(passed, ++rounds);
    return roundsHome.get(print);
  }

  while (layer.length) {
    const following = [];
    for (const w of layer) {
      const print = printOf(w);
      let how = 'everything heals';
      try {
        const rounds = wayHome(w, print);
        // Somebody who asked to stay gets their time, so that is no dead end.
        if (!w.judge.stay_until) longest = Math.max(longest, rounds);
        const steps = next(w);
        for (;;) {
          how = 'the next round';
          const { value, done } = steps.next();
          if (done) break;
          const [name, after] = value;
          if (after.judge.number > lastNumber) continue;
          const mark = printOf(after);
          if (from.has(mark)) continue;
          from.set(mark, { print, how: name });
          following.push(after);
        }
      } catch (error) {
        if (!(error instanceof Broken)) throw error;
        return { broken: error.message, how: [...wayTo(print), how], worlds: from.size };
      }
      if (from.size >= most) return { worlds: from.size, whole: false, longest: longest * round };
    }
    layer = following;
  }
  return { worlds: from.size, whole: true, longest: longest * round };
}
