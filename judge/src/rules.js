/**
 * Who commands: home or the stand-in. Pure: no storage, no clock, no randomness of its own, so that the tests can try every order
 * of faults on the same file that runs at Cloudflare.
 *
 * step(state, event, now, random) -> { state, answer, messages }
 *   state     null for a judge that remembers nothing; { phase: 'lost', challenge } until home has set it up
 *   event     request | telegram | alarm | sent | hooked
 *   now       unix seconds
 *   random    () -> a new unguessable id
 *   answer    { status, body } for whoever asked; body.grant is the payload that the caller signs
 *   messages  what to do at Telegram now. A `sent` or `hooked` event tells how it went.
 */
const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;
/** Home is dark after this silence, and a question stands open for as long. */
export const DARK = 5 * MINUTE;
/** One minute may be lost on the way, two may not. */
export const GAP = 150;
export const GRANT = HOUR;
/** The stand-in stops by its own clock. Everybody else waits a little longer. */
export const MARGIN = 30;
export const CALM = 5 * MINUTE;
export const LONG_CALM = 30 * MINUTE;
export const BUTTON = 15 * MINUTE;
/** Buttons are made anew a little before they end, so that there is never a minute without. */
const RENEW = 90;
const RETRY = 30;
/** Home is well, but cannot read the list: after this long somebody has to hear of it. */
export const UNREAD = 30 * MINUTE;
/**
 * Far enough that a clock which is years ahead still counts: its sender keeps the counter and only goes up from it, so refusing
 * would lock it out long after the clock is right again. What lies beyond would leave no room to go up.
 */
const AHEAD = 100 * 365 * DAY;
const CHALLENGE = 10 * MINUTE;

const ACTS = {
  question: ['now', 'no'],
  survival: ['people', 'stop'],
  people: ['stop'],
  return: ['back', 'stay', 'stop'],
  unread: ['stop']
};
const COMMANDS = {
  '/survival': 'survival',
  '/sopravvivenza': 'survival',
  '/status': 'status',
  '/stato': 'status',
  '/start': 'status'
};

const whole = (value) => Number.isSafeInteger(value) && value >= 0;
const NUMBER_MOST = 2 ** 40;
const isNumber = (value) => whole(value) && value <= NUMBER_MOST;
const isKey = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const isId = (value) => /^\d{1,20}$/.test(String(value));

export const isLost = (s) => s === null || s.phase === 'lost';
const homeHere = (s, now) => s.home_at !== null && now - s.home_at <= GAP;
const homeSilence = (s, now) => now - Math.max(s.home_at ?? 0, s.anew_at);
const standinSilence = (s, now) => now - Math.max(s.standin.at ?? 0, s.anew_at);
/** Whether a server other than home was ever given this number, and may still hold it. */
const lent = (s) => s.grant.kind !== 'home' && s.grant.number === s.number;
const grantOver = (s, now) => !lent(s) || now >= s.grant.not_after + MARGIN;
const readAll = (s) => lent(s) && s.read?.number === s.number && s.read.up_to >= s.last;

/** What the second pair of eyes says about a silence of home. */
function secondEye(s, now) {
  if (s.standin.at === null || standinSilence(s, now) > GAP) return 'away';
  if (!s.standin.ready || !sharesFor(s)) return 'unready';
  const since = now - Math.max(s.standin.heard_home_at, s.anew_at);
  if (since >= DARK) return 'dark';
  // It heard home when the judge did, or a little later: too early to say that the two disagree.
  return now - s.standin.heard_home_at > GAP ? 'wait' : 'hears';
}

/** A question once asked stands while the judge counts silences anew. It falls only when the stand-in could not or need not. */
const stillAsks = (s, now) => !['away', 'unready'].includes(secondEye(s, now)) && now - s.standin.heard_home_at >= DARK;

/** The halves that open the box which the stand-in holds: it may still be the one from before the last setup. */
const sharesFor = (s) => s.shares.find((share) => share.box_number <= s.standin.box_number);

/* Messages. One message at a time carries buttons, and it is the one of the phase. */

const say = (s, now, key, params = {}) =>
  s.outbox.push({ id: `m${++s.message_count}`, do: 'send', turn: s.turn, at: now, tried_at: null, key, params });

function makeButtons(s, now, random) {
  s.buttons = s.message.acts.map((act) => ({ id: random(), act, until: now + BUTTON }));
}

function show(s, now, random, key, params, acts) {
  if (s.message) closeMessage(s, now, 'superseded');
  const id = `m${++s.message_count}`;
  s.message = { id, message_id: null, revision: 0, key, params, acts };
  s.outbox.push({ id, do: 'send', turn: s.turn, at: now, tried_at: null });
  makeButtons(s, now, random);
}

/** Changes the message with the buttons in place. If it has not arrived yet, it arrives as it is now. */
function rewrite(s, now, random, key, params, acts) {
  if (!s.message) return show(s, now, random, key, params, acts);
  Object.assign(s.message, { key, params, acts, revision: s.message.revision + 1 });
  makeButtons(s, now, random);
  editCurrent(s, now);
}

function editCurrent(s, now) {
  const { id, message_id } = s.message;
  if (message_id === null) return;
  s.outbox = s.outbox.filter((entry) => entry.message_id !== message_id);
  s.outbox.push({ id, do: 'edit', message_id, turn: s.turn, at: now, tried_at: null });
}

/** Its buttons go, and it says what became of it. */
function closeMessage(s, now, key, params = {}) {
  const message = s.message;
  s.message = null;
  s.buttons = [];
  if (!message) return;
  s.outbox = s.outbox.filter((entry) => entry.id !== message.id);
  if (message.message_id !== null) finalEdit(s, now, message.message_id, key, params);
}

function finalEdit(s, now, message_id, key, params = {}) {
  s.outbox.push({
    id: `m${++s.message_count}`,
    do: 'edit',
    message_id,
    turn: s.turn,
    at: now,
    tried_at: null,
    key,
    params
  });
}

/* The phases. */

function enter(s, now, phase, key, params) {
  s.phase = phase;
  s.turn += 1;
  s.question_at = null;
  s.return_at = null;
  s.stay_until = null;
  s.waiting_at = null;
  if (key) closeMessage(s, now, key, params);
}

const copyAge = (s) => ({ box_at: s.standin.box_at });

function ask(s, now, random) {
  enter(s, now, 'question');
  s.told = [];
  show(s, now, random, 'question', copyAge(s), ACTS.question);
}

function notice(s, now, what) {
  if (s.told.includes(what)) return;
  s.told.push(what);
  s.turn += 1;
  say(s, now, what);
}

function survive(s, now, random) {
  enter(s, now, 'survival', 'started');
  s.number += 1;
  s.kind = 'network';
  s.last = 0;
  s.stopped = false;
  s.waiting_told = false;
  s.told = [];
  show(s, now, random, 'survival', copyAge(s), ACTS.survival);
}

function returnHome(s, now, random) {
  enter(s, now, 'return', 'home_seen');
  s.waiting_told = false;
  startCalm(s, now);
  show(s, now, random, 'return', {}, ACTS.return);
}

function startCalm(s, now) {
  s.return_at = now;
  s.returns = s.returns.filter((at) => now - at < 6 * HOUR);
  s.calm = s.returns.length >= 2 ? LONG_CALM : CALM;
}

function close(s, now, key, declined) {
  enter(s, now, 'closing', key);
  s.declined = declined;
  s.stopped = false;
}

/** Command is home's again, or nobody's while home is away. Whatever home has not read stays marked. */
function finish(s, now) {
  const missing = lent(s) && !(s.stopped && readAll(s));
  if (missing) s.unread.push({ number: s.number, last: s.last, final: s.stopped });
  const here = homeHere(s, now);
  const codes = s.kind === 'people';
  enter(s, now, 'home', 'ended');
  s.number += 1;
  s.grant = homeGrant(s, now);
  s.kind = null;
  s.told = [];
  if (here) {
    s.returns.push(now);
    say(s, now, missing ? 'home_unread' : 'home');
  } else if (s.declined) {
    say(s, now, 'nobody', { codes });
  }
}

const homeGrant = (s, now) => ({
  number: s.number,
  kind: 'home',
  server_key: s.home_key,
  issued_at: now,
  not_after: 0
});

/** Everything that follows from time alone. Runs after each event, so that what arrived is heard before a time is called over. */
function settle(s, now, random) {
  if (s.phase === 'question') {
    if (!stillAsks(s, now)) {
      enter(s, now, 'home', 'withdrawn');
    } else if (s.question_at !== null && now - s.question_at >= DARK) {
      survive(s, now, random);
    }
  }
  if (s.phase === 'survival') {
    if (standinSilence(s, now) > DARK) notice(s, now, 'standin_lost');
    // Nobody is left who could hand the list over, and the last grant has ended by itself.
    if (homeHere(s, now) && standinSilence(s, now) > GAP && grantOver(s, now)) finish(s, now);
  }
  if (s.phase === 'survival' && s.waiting_at !== null && now - s.waiting_at >= UNREAD && homeHere(s, now)) {
    s.waiting_at = null;
    s.waiting_told = true;
    show(s, now, random, 'unread', {}, ACTS.unread);
  }
  if (s.phase === 'return') {
    if (now - Math.max(s.home_at, s.anew_at) > GAP) backToSurvival(s, now, random);
    else if (now - s.return_at >= s.calm) close(s, now, 'returning', false);
  }
  if (s.phase === 'closing') {
    // The end of the grant counts whatever the stand-in says: nothing is renewed here, so it cannot keep home out.
    const handedOver = s.stopped && (readAll(s) || !homeHere(s, now));
    if (handedOver || grantOver(s, now)) finish(s, now);
  }
  if (s.phase === 'home' && !s.off && !s.declined && homeSilence(s, now) >= DARK) {
    const eye = secondEye(s, now);
    if (eye === 'dark') ask(s, now, random);
    else if (eye !== 'wait') notice(s, now, eye);
  }
  renewButtons(s, now, random);
}

function backToSurvival(s, now, random) {
  enter(s, now, 'survival');
  showSurvival(s, now, random, 'home_lost');
}

function showSurvival(s, now, random, why) {
  const acts = s.kind === 'people' ? ACTS.people : ACTS.survival;
  rewrite(s, now, random, 'survival', { ...copyAge(s), kind: s.kind, why }, acts);
}

function renewButtons(s, now, random) {
  if (!s.message || !s.buttons.length || now < s.buttons[0].until - RENEW) return;
  if (s.phase === 'survival' && s.message.message_id !== null) {
    // Survival can last for days, a button may not. /status brings new ones.
    s.message.params = { ...s.message.params, quiet: true };
    s.message.acts = [];
  }
  s.message.revision += 1;
  makeButtons(s, now, random);
  editCurrent(s, now);
}

/* Home and the stand-in. */

const refuse = (status, error, more = {}) => ({ refused: { status, body: { error, ...more } } });

function readSettings(settings) {
  if (!settings || typeof settings !== 'object') return null;
  const { standin_key, bot_token, chat, person, language, share_network, share_people, box_number } = settings;
  const good =
    [standin_key, share_network, share_people].every(isKey) &&
    typeof bot_token === 'string' &&
    /^\d{1,20}:[\w-]{20,100}$/.test(bot_token) &&
    isId(chat) &&
    // In a private chat both are the same. A group, where others could press, never is.
    String(chat) === String(person) &&
    ['it', 'en'].includes(language) &&
    isNumber(box_number);
  if (!good) return null;
  return {
    kept: { standin_key, bot_token, chat: String(chat), person: String(person), language },
    share: { box_number, network: share_network, people: share_people }
  };
}

const noStandin = () => ({ at: null, heard_home_at: 0, box_number: 0, box_at: 0, ready: false });

const newState = (now) => ({
  phase: 'home',
  number: 0,
  time: now,
  anew_at: now,
  counters: { home: 0, standin: 0 },
  shares: [],
  home_at: now,
  standin: noStandin(),
  declined: false,
  told: [],
  question_at: null,
  return_at: null,
  calm: CALM,
  stay_until: null,
  returns: [],
  kind: null,
  last: 0,
  stopped: false,
  read: null,
  unread: [],
  grant: null,
  turn: 0,
  message: null,
  buttons: [],
  outbox: [],
  message_count: 0,
  commands_at: {},
  settings: null,
  hook: null,
  old_hooks: [],
  off: false,
  waiting_at: null,
  waiting_told: false
});

function setup(before, event, now, random) {
  const read = readSettings(event.settings);
  if (!read || !isNumber(event.number) || !isKey(event.home_key)) return refuse(400, 'bad_request');
  const lost = isLost(before);
  // An old setup that somebody kept would count again, because the counters are lost as well.
  const challenge = lost && freshChallenge(before, now);
  if (lost && (!challenge || event.challenge !== challenge)) {
    const state = nothingKnown(before, now, random);
    return { ...refuse(409, 'challenge', { challenge: state.challenge.value }), state };
  }
  const s = lost ? newState(now) : before;
  heardHome(s, now);
  if (s.phase !== 'home') return refuse(409, 'not_now', { phase: s.phase });

  s.home_key = event.home_key;
  // Home may have missed a change of command that nobody here remembers either.
  if (lost && event.number > 0) s.number = event.number + 2;
  else if (event.number > s.number) s.number = event.number + 1;
  else if (lost) s.number = 1;
  if (s.grant?.number !== s.number || s.grant.server_key !== s.home_key) s.grant = homeGrant(s, now);

  const { kept, share } = read;
  if (s.settings?.standin_key !== kept.standin_key) {
    s.standin = noStandin();
    s.counters.standin = 0;
    // The new one knows nothing of the lists of the one before, and must not be asked to call them empty.
    for (const list of s.unread) list.final = true;
    s.shares = [];
  }
  s.shares = [share, ...s.shares.filter((other) => other.box_number < share.box_number)].slice(0, 2);
  if (s.settings?.bot_token !== kept.bot_token || s.hook?.url !== event.url) {
    if (s.settings?.bot_token !== kept.bot_token) unhook(s, now);
    s.old_hooks = s.old_hooks.filter(({ token }) => token !== kept.bot_token);
    s.hook = { url: event.url, secret: random(), done: false, tried_at: null };
  }
  s.settings = kept;
  s.off = false;
  return { s, answer: () => forHome(s) };
}

/** Its webhook has to go, and only for that the token stays a little longer. */
function unhook(s, now) {
  const token = s.settings?.bot_token;
  if (token) s.old_hooks.push({ id: `h${++s.message_count}`, token, at: now, tried_at: null });
}

/** Survival mode is off at home. The counters and the key of the stand-in stay, so that nothing old counts and it still hears. */
function off(s, event, now) {
  if (!isNumber(event.number)) return refuse(400, 'bad_request');
  heardHome(s, now);
  if (s.phase !== 'home') return refuse(409, 'not_now', { phase: s.phase });
  unhook(s, now);
  Object.assign(s, { off: true, shares: [], hook: null, message: null, buttons: [], outbox: [], commands_at: {} });
  s.settings = { standin_key: s.settings.standin_key };
  return { s, answer: () => forHome(s) };
}

/** Whatever home signs proves that it is there. Nothing else follows from it: only what it says that it has read brings it back. */
function heardHome(s, now) {
  s.home_at = now;
  s.declined = false;
  if (s.phase === 'question') {
    enter(s, now, 'home', 'home_again');
  } else if (s.phase === 'home' && s.told.length) {
    s.turn += 1;
    say(s, now, 'home_back');
  }
  if (s.phase === 'home') s.told = [];
}

function hello(s, event, now, random) {
  const { read = null, number } = event;
  if (!isNumber(number) || (read !== null && !(isNumber(read?.number) && isNumber(read.up_to)))) {
    return refuse(400, 'bad_request');
  }
  const gone = homeSilence(s, now) > GAP;
  heardHome(s, now);
  s.read = read && { number: read.number, up_to: read.up_to };
  if (read) {
    s.unread = s.unread.filter(
      // Home has seen the signed end of the list: then it does not matter what else the stand-in told the judge.
      (list) => !(list.number === read.number && (read.stopped === true || (list.final && read.up_to >= list.last)))
    );
  }
  if (s.phase === 'return' && gone) {
    backToSurvival(s, now, random);
  } else if (s.phase === 'survival' && readAll(s) && now >= (s.stay_until ?? 0)) {
    returnHome(s, now, random);
  }
  if (s.phase === 'survival' && !s.waiting_told) {
    if (readAll(s)) s.waiting_at = null;
    else if (gone || s.waiting_at === null) s.waiting_at = now;
  }
  return { s, answer: () => forHome(s) };
}

const forHome = (s) => ({
  phase: s.phase,
  number: s.number,
  commands: s.phase === 'home',
  // While the stand-in stands in, an older list without an end cannot be settled and must not keep home from the running one.
  unread: s.unread.find((list) => list.final || s.phase === 'home')?.number ?? null,
  // All the same the box has to leave it at the stand-in.
  oldest_unread: s.unread[0]?.number ?? null,
  grant: s.grant,
  lost: false,
  back_at: s.phase === 'return' ? s.return_at + s.calm : null
});

function watch(s, event, now) {
  const { heard_home_at, box_number, box_at, ready, last, stopped = null } = event;
  const good =
    [heard_home_at ?? 0, box_number ?? 0, box_at ?? 0, last ?? 0, stopped ?? 0].every(isNumber) &&
    typeof ready === 'boolean';
  if (!good) return refuse(400, 'bad_request');
  s.standin = {
    at: now,
    heard_home_at: Math.min(heard_home_at ?? 0, now),
    box_number: box_number ?? 0,
    box_at: Math.min(box_at ?? 0, now),
    ready
  };
  // Once the stand-in holds a box of the newest setup, the halves of the one before open nothing any more.
  const newest = s.shares[0];
  if (newest && newest === sharesFor(s)) s.shares = [newest];
  if (s.phase === 'survival') s.told = [];
  // Before it was given this number, its list is still the one of the survival before.
  if (lent(s)) s.last = last ?? 0;
  if (s.phase === 'closing' && stopped === s.number) s.stopped = true;
  for (const list of s.unread) {
    if (list.number === stopped) Object.assign(list, { last: last ?? 0, final: true });
  }
  return { s, answer: () => forStandin(s, now) };
}

function forStandin(s, now) {
  const standing = s.phase === 'survival' || s.phase === 'return';
  if (standing) {
    s.grant = {
      number: s.number,
      kind: s.kind,
      server_key: s.settings.standin_key,
      issued_at: now,
      not_after: now + GRANT
    };
  }
  const share = standing ? sharesFor(s) : null;
  // A list whose end nobody has confirmed. Its number goes along, for a stand-in that never got the grant for it.
  const open = standing ? null : s.phase === 'closing' ? s.number : s.unread.find((list) => !list.final)?.number;
  return {
    phase: s.phase,
    number: s.number,
    grant: standing ? s.grant : null,
    share_network: share?.network ?? null,
    share_people: s.kind === 'people' ? (share?.people ?? null) : null,
    stop: Boolean(open),
    stop_number: open ?? null
  };
}

function request(before, event, now, random) {
  const { from, counter } = event;
  if (!['home', 'standin'].includes(from) || !whole(counter)) return refuse(400, 'bad_request');
  // The sender signed it, so telling it the last counter gives nothing away and helps one whose clock went back.
  const lost = isLost(before);
  const highest = lost ? 0 : before.counters[from];
  if (counter <= highest) return refuse(409, 'counter', { counter: highest });
  if (counter > (now + AHEAD) * 1000) return refuse(409, 'counter_ahead', { counter: highest, now });

  let done;
  if (from === 'home' && event.event === 'setup') done = setup(before, event, now, random);
  else if (from === 'home' && ['hello', 'off'].includes(event.event)) {
    if (lost) return forgotten(before, now, random);
    done = event.event === 'hello' ? hello(before, event, now, random) : off(before, event, now);
  } else if (from === 'standin' && event.event === 'watch') {
    done = lost ? refuse(409, 'lost') : watch(before, event, now);
  } else return refuse(400, 'bad_request');

  if (done.s) done.s.counters[from] = counter;
  return done;
}

/* A judge without a memory. */

const freshChallenge = (state, now) => (now < (state?.challenge.until ?? 0) ? state.challenge.value : null);

/** The challenge stays the same until it is used or has ended, so that two requests of home do not spoil it for each other. */
function nothingKnown(state, now, random) {
  if (freshChallenge(state, now)) return state;
  return { phase: 'lost', challenge: { value: random(), until: now + CHALLENGE } };
}

function forgotten(before, now, random) {
  const state = nothingKnown(before, now, random);
  const nobody = { phase: 'lost', number: 0, commands: false, unread: null, grant: null, lost: true, back_at: null };
  return { refused: { status: 200, body: { ...nobody, challenge: state.challenge.value } }, state };
}

/* Telegram. */

function telegram(s, { update }, now, random) {
  const press = update?.callback_query;
  if (press) return { s, extra: pressed(s, press, now, random) };
  const message = update?.message;
  if (typeof message?.text === 'string' && isBound(s, message.chat, message.from)) {
    written(s, message.text, now, random);
  }
  return { s };
}

const isBound = (s, chat, from) =>
  chat?.type === 'private' && String(chat.id) === s.settings.chat && String(from?.id) === s.settings.person;

function pressed(s, press, now, random) {
  if (!isBound(s, press.message?.chat, press.from)) return [];
  const button = s.buttons.find(({ id, until }) => id === press.data && now < until);
  const answer = (key) => [{ do: 'answer', callback_id: String(press.id), key }];
  if (!button) return answer('old_button');
  if (button.act === 'now' && !stillAsks(s, now)) return answer('old_button');
  s.buttons = s.buttons.filter(({ id }) => id !== button.id);
  if (button.act === 'now') survive(s, now, random);
  if (button.act === 'no') {
    enter(s, now, 'home', 'declined');
    s.declined = true;
  }
  if (button.act === 'people') {
    s.kind = 'people';
    showSurvival(s, now, random);
  }
  if (button.act === 'stop') close(s, now, 'stopping', true);
  if (button.act === 'back') close(s, now, 'returning', false);
  if (button.act === 'stay') {
    enter(s, now, 'survival');
    s.stay_until = now + DAY;
    showSurvival(s, now, random, 'stay');
  }
  return answer('done');
}

function written(s, text, now, random) {
  const command = COMMANDS[text.trim().split(/[\s@]/)[0].toLowerCase()];
  if (!command || now - (s.commands_at[command] ?? -MINUTE) < MINUTE) return;
  s.commands_at[command] = now;
  if (command === 'survival' && s.phase === 'home' && homeSilence(s, now) >= DARK) {
    s.declined = false;
    s.told = [];
    // Asks, or says what is in the way, as after the five minutes.
    settle(s, now, random);
    if (s.phase === 'question' || s.told.length) return;
  }
  if (s.message) {
    // The newest message has the buttons. The time that runs is not touched.
    const { key, params, acts } = s.message;
    if (s.phase === 'survival') {
      closeMessage(s, now, 'superseded');
      showSurvival(s, now, random);
    } else show(s, now, random, key, params, acts);
    return;
  }
  say(s, now, 'status', {
    phase: s.phase,
    home_at: s.home_at,
    standin_at: s.standin.at,
    box_at: s.standin.box_at,
    declined: s.declined,
    unread: s.unread.length > 0
  });
}

/** How a message went. `gone` means that Telegram will never take it. */
function sent(s, event, now) {
  const entry = s.outbox.find(({ id, do: what }) => id === event.id && what === event.do);
  const current = s.message?.id === event.id ? s.message : null;
  // The five minutes of the question begin when it was shown, or when Telegram would not take it.
  if (current && s.phase === 'question') s.question_at ??= now;
  const overtaken = event.do === 'edit' && current && current.revision !== event.revision;
  if (entry && !overtaken && (event.ok || (event.gone && event.do === 'edit'))) {
    s.outbox = s.outbox.filter((other) => other !== entry);
  }
  if (!event.ok || event.do !== 'send' || !event.message_id) return { s };
  if (current) {
    current.message_id = event.message_id;
    if (current.revision !== event.revision) editCurrent(s, now);
  } else if (event.buttons) {
    // It arrived after its question was closed.
    finalEdit(s, now, event.message_id, 'superseded');
  }
  return { s };
}

function hooked(s, event) {
  if (!event.old) {
    if (s.hook?.secret === event.secret && event.ok) s.hook.done = true;
    return { s };
  }
  if (!s.old_hooks.some(({ id }) => id === event.old)) {
    // The same bot was given again meanwhile, and may just have lost its new webhook.
    if (s.hook) s.hook.done = false;
  } else if (event.ok) {
    s.old_hooks = s.old_hooks.filter(({ id }) => id !== event.old);
  }
  return { s };
}

/** Until the question answers itself. */
function secondsLeft(s, now) {
  if (s.phase === 'question') return s.question_at === null ? DARK : s.question_at + DARK - now;
  return s.phase === 'return' ? s.return_at + s.calm - now : null;
}

/** What is due now, and still true. Marked before it goes out, so that nobody sends it twice at the same time. */
function handOut(s, now, isAlarm) {
  if (s.off) s.outbox = [];
  s.outbox = s.outbox.filter(
    (entry) => entry.id === s.message?.id || (entry.do === 'send' ? entry.turn === s.turn : now - entry.at < DAY)
  );
  const due = (thing) => thing.tried_at === null || (isAlarm && now - thing.tried_at >= RETRY);
  const messages = [];
  s.old_hooks = s.old_hooks.filter(({ at }) => now - at < DAY);
  for (const old of s.old_hooks.filter(due)) {
    old.tried_at = now;
    messages.push({ do: 'unhook', id: old.id });
  }
  if (s.hook && !s.hook.done && due(s.hook)) {
    s.hook.tried_at = now;
    messages.push({ do: 'hook' });
  }
  for (const entry of s.outbox.filter(due)) {
    entry.tried_at = now;
    const current = entry.id === s.message?.id ? s.message : null;
    messages.push({
      do: entry.do,
      id: entry.id,
      message_id: entry.message_id ?? null,
      key: (current ?? entry).key,
      params: { ...(current ?? entry).params, left: secondsLeft(s, now) },
      buttons: current ? s.buttons.map(({ id, act }) => ({ id, act })) : [],
      revision: current?.revision ?? 0
    });
  }
  return messages;
}

/** Whether time can still change anything, so that a judge that is off or lost costs nothing. */
export const needsTime = (state) => !isLost(state) && (!state.off || state.old_hooks.length > 0);

export function step(before, event, clock, random) {
  if (isLost(before) && event.type !== 'request') return { state: before, answer: null, messages: [] };
  const state = structuredClone(before);
  // A clock that goes back does not count.
  const now = Math.max(clock, state?.time ?? 0);
  if (!isLost(state)) {
    if (now - state.time > GAP) judgeWasAway(state, now);
    state.time = now;
  }

  const done =
    event.type === 'request'
      ? request(state, event, now, random)
      : event.type === 'telegram'
        ? telegram(state, event, now, random)
        : event.type === 'sent'
          ? sent(state, event, now)
          : event.type === 'hooked'
            ? hooked(state, event)
            : { s: state };
  if (done.refused) return { state: done.state ?? before, answer: done.refused, messages: [] };

  const { s } = done;
  settle(s, now, random);
  const answer = done.answer ? { status: 200, body: done.answer() } : null;
  return { state: s, answer, messages: [...(done.extra ?? []), ...handOut(s, now, event.type === 'alarm')] };
}

/** It could hear nobody meanwhile, so nobody's silence means anything yet. */
function judgeWasAway(s, now) {
  s.anew_at = now;
  if (s.question_at !== null) s.question_at = now;
  if (s.phase === 'return') startCalm(s, now);
  if (s.waiting_at !== null) s.waiting_at = now;
}
