/**
 * Survival mode, the side of this server (ADR 0097). A stand-in elsewhere keeps the network going while this server is dark,
 * and may only take away. A judge says whose turn it is. Here: what a start asks before anybody from outside is answered, what
 * is said each minute, and what the platform's administrators decide. It is off until one of them switches it on.
 */
const crypto = require('node:crypto');
const { getPgPool, isPostgres } = require('../db/index');
const AclEngine = require('./AclEngine');
const Calls = require('./StandInCalls');
const { CAPABILITY } = require('./StandInBox');
const EnrollmentService = require('./EnrollmentService');
const Envelope = require('./StandInEnvelope');
const { nodeVisibility } = require('./FleetVisibility');
const Held = require('./StandInHeld');
const { sightOf } = require('./HiddenGroups');
const List = require('./StandInList');
const MfaSessionService = require('./MfaSessionService');
const State = require('./StandInState');
const { telegramOf } = require('./StandInTelegram');
const logger = require('../utils/logger');
const { forwardAuditEvent, logAuditEvent, recordAuditEvent } = require('../utils/audit');

const MINUTE_MS = 60_000;
const BOX_MS = 5 * MINUTE_MS;
/** How often it looks whether something changed. A change is sent once nothing more came for one look. */
const LOOK_MS = 1_500;
/** The longest a start waits for the two. The house must never wait longer than this for anybody outside. */
const PATIENCE_MS = 60_000;
const DRILL_MINUTES = 25;
const CODES = 10;
const CODE_LETTERS = '0123456789abcdefghjkmnpqrstvwxyz';

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());

// --- The start ---------------------------------------------------------------

let gate = null;
let startedAt = null;

/** Whether this server has just started and does not know yet who commands. */
const isAsking = () => gate !== null;
const opened = () => gate ?? Promise.resolve();

const standsInNow = (row) => ['survival', 'return', 'closing'].includes(row.phase);

/** Asks for the list once more if the word of the judge that it needs came only after it, in the answer of the judge. */
async function listWithWord(judge, list, timeoutMs) {
  const [, answer] = await Promise.all([judge, list]);
  const { list_trouble: trouble, people_number: people, running_number: running } = await State.read();
  const known = [people, running];
  const waited = trouble === 'without_grant' && answer?.list && known.includes(answer.list.number);
  return waited ? Calls.readList(timeoutMs).catch(failed) : answer;
}

/** One time around: true when it is known what to do. */
async function askTogether(timeoutMs) {
  const judge = Calls.hello(timeoutMs).catch(failed);
  const list = listWithWord(judge, Calls.readList(timeoutMs).catch(failed), timeoutMs);
  // Nobody stands in, and nothing is unread: no need to hear the other one.
  const atOnce = judge.then((row) =>
    row && !standsInNow(row) && !State.listMissing(row) ? true : new Promise(() => {})
  );
  const both = Promise.all([judge, list]).then(async ([row, answer]) => {
    if (row) {
      const now = await State.read();
      if (!State.listMissing(now)) {
        // So that the judge can begin the return.
        await Calls.hello(timeoutMs).catch(failed);
        return true;
      }
      // Command is here again and only its list is missing, or it is one that asking again makes no better.
      return !standsInNow(now) || Boolean(answer && now.list_trouble);
    }
    return Boolean(answer);
  });
  return Promise.race([atOnce, both]);
}

const failed = (err) => {
  logger.warn(`[STAND-IN] ${err.message}`);
  return null;
};

async function askUntilKnown(until, pauseMs) {
  while (Date.now() < until) {
    if (await askTogether(Math.max(1, Math.min(10_000, until - Date.now()))).catch(failed)) return true;
    await sleep(Math.min(pauseMs, Math.max(0, until - Date.now())));
  }
  return false;
}

/**
 * At a start, before the first request: shuts out everybody until the judge and the stand-in were heard, or the patience is
 * over. Never fails, and is over at once while survival mode is off.
 */
async function begin({ patienceMs = PATIENCE_MS, pauseMs = 3000 } = {}) {
  if (!isPostgres()) return;
  try {
    startedAt = new Date();
    const row = await State.read();
    if (!row?.on_since) return;
    if (row.drill_until) await State.change({ drill_until: null });
  } catch (err) {
    failed(err);
    return;
  }
  const until = Date.now() + patienceMs;
  gate = Promise.race([askUntilKnown(until, pauseMs), sleep(patienceMs)])
    .catch(failed)
    .then((known) => {
      gate = null;
      if (!known) logger.warn('[STAND-IN] it is not known who commands: this server works alone and goes on asking');
    });
}

// --- Each minute -------------------------------------------------------------

let round = null;

/** One round at a time: a slow answer must not make a second one. */
function tick() {
  round ??= oneRound().finally(() => {
    round = null;
  });
  return round;
}

async function oneRound() {
  let row = await State.read();
  if (row?.ending) await Calls.tellOff();
  if (!row?.on_since) return;
  if (row.drill_until) {
    if (row.drill_until > new Date()) return;
    await endDrill();
  }
  const before = row;
  const judge = Calls.hello();
  await listWithWord(judge, Calls.readList());
  row = await judge;
  const now = await State.read();
  // What was just read is told at once, or the return would begin a minute later.
  const readOn = now.read_number !== before.read_number || now.read_up_to !== before.read_up_to;
  if (row && (readOn || now.read_whole !== before.read_whole)) row = await Calls.hello();
  if (row) await Calls.readEarlier();
  if (row && (await Calls.setup())) await Calls.sendBox();
  else if (Calls.boxAge() >= BOX_MS) await Calls.sendBox();
}

let seen = null;
let sent = null;
let looking = false;
let restUntil = 0;

/** Sends the box once something in it changed, after things have come to rest for one look. */
async function look() {
  if (looking || Date.now() < restUntil) return;
  looking = true;
  try {
    const row = await State.read();
    if (!row?.on_since || row.drill_until || !row.settings_hash) return;
    const now = await Calls.fingerprint();
    const calm = now === seen;
    seen = now;
    if (!calm || now === sent) return;
    if (await Calls.sendBox({ onlyIfChanged: true })) sent = now;
    // One that does not answer is not asked at each look.
    else restUntil = Date.now() + MINUTE_MS / 2;
  } finally {
    looking = false;
  }
}

let timers = [];

function startSweeper({ leads = () => true } = {}) {
  if (!isPostgres() || timers.length > 0) return;
  const guarded = (work) => () => {
    if (isAsking() || !leads()) return;
    work().catch(failed);
  };
  timers = [setInterval(guarded(tick), MINUTE_MS), setInterval(guarded(look), LOOK_MS)];
  timers.forEach((timer) => timer.unref());
  opened().then(guarded(tick));
}

function stopSweeper() {
  timers.forEach(clearInterval);
  timers = [];
  seen = null;
  sent = null;
  restUntil = 0;
}

// --- What administrators do --------------------------------------------------

/** An address of one of the two, without a slash at its end, or null. */
function addressOf(text) {
  if (typeof text !== 'string' || text.length > 512 || !URL.canParse(text)) return null;
  const url = new URL(text);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

const event = (actor, ipAddress, eventType, message, more = {}) => ({
  eventType,
  // About the platform, no single organisation.
  organizationId: null,
  severity: 'warn',
  actorUserId: actor.id,
  actorUsername: actor.username,
  message,
  ipAddress,
  ...more
});

/** The caller's second factor is spent here, in the same transaction. Their password was checked before. */
async function withProof(actor, proof, work) {
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const audit = await EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query('SELECT role, status FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    if (rows[0]?.role !== 'super-admin' || rows[0].status !== 'active') {
      throw refuse(403, 'administrators_only', 'Only an administrator of the platform can do this');
    }
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
    return recordAuditEvent(client, await work(client));
  });
  forwardAuditEvent(audit);
  await State.read();
}

async function prepare(actor, ipAddress) {
  if (await State.prepare()) {
    await logAuditEvent(
      event(actor, ipAddress, 'STAND_IN_PREPARED', `${actor.username} made the keys for survival mode`)
    );
  }
}

/** Reads what the page sends for switching on. Throws for what cannot be meant. */
function readChoice(body) {
  const bad = (message) => refuse(400, 'invalid_request', message);
  const [url, judgeUrl] = [addressOf(body.stand_in_url), addressOf(body.judge_url)];
  if (!url || !judgeUrl) throw bad('stand_in_url and judge_url are https addresses');
  const [serverKey, judgeKey] = [body.stand_in_key, body.judge_key].map((k) =>
    String(k ?? '')
      .trim()
      .toLowerCase()
  );
  if (![serverKey, judgeKey].every(Envelope.isKey) || serverKey === judgeKey) {
    throw bad('stand_in_key and judge_key are two different keys of 64 characters');
  }
  const days = body.backup_days ?? 30;
  if (!Number.isInteger(days) || days < 1 || days > 90) throw bad('backup_days is a whole number from 1 to 90');
  return { url, judge_url: judgeUrl, server_key: serverKey, judge_key: judgeKey, backup_days: days };
}

async function turnOn(body, actor, { proof, ipAddress }) {
  const choice = readChoice(body);
  const before = await State.read();
  if (!before) throw refuse(409, 'not_prepared', 'Make the keys of this server first and give them to the other two');
  if ([choice.server_key, choice.judge_key].includes(before.home_key)) {
    throw refuse(400, 'invalid_request', 'This is the key of this server itself');
  }
  if (!(await telegramOf(actor.id))) {
    throw refuse(409, 'no_telegram_chat', 'Link your own chat with the bot of the outside watch first');
  }
  refuseWhileAway(before);
  await withProof(actor, proof, async (client) => {
    const row = await State.read(client);
    if (!row.on_since) await State.newCredentials(row, client);
    const other = ['server_key', 'judge_key'].some((name) => row[name] !== choice[name]);
    await State.change(
      {
        ...choice,
        on_since: new Date(),
        chosen_by: actor.id,
        settings_hash: null,
        ending: false,
        phase: null,
        drill_until: null,
        judge_trouble: null,
        stand_in_trouble: null,
        // What another judge said, or signed, says nothing any more.
        ...(other && { home_grant: null, running_until: null, box_at: null })
      },
      client
    );
    if (other) {
      await client.query(
        `UPDATE stand_in SET home_grant_number = 0, running_number = NULL, people_number = NULL, away_number = NULL,
                away_since = NULL, list_trouble = NULL, codes_number = 0`
      );
      // The same stand-in still holds a list that was not read, whoever judges now, and the devices have to hear how far the
      // others were. With another one the person has settled it: what the former alone closed is over for the devices.
      if (row.server_key && row.server_key !== choice.server_key) {
        await client.query(
          'UPDATE stand_in SET read_number = NULL, read_up_to = 0, read_whole = FALSE, unread_number = NULL'
        );
        await State.retire(row.server_key, client);
      }
    }
    await AclEngine.bumpNetmap(client);
    return event(actor, ipAddress, 'STAND_IN_ON', `${actor.username} switched survival mode on`, {
      metadata: { stand_in: choice.url, judge: choice.judge_url }
    });
  });
  await tick();
}

/** While somebody else commands, or may, nothing of the settings changes. */
function refuseWhileAway(row) {
  if (row.on_since && row.running_until && row.running_until > new Date()) {
    throw refuse(409, 'stand_in_commands', 'The stand-in is in command, or was a moment ago: wait until it is over');
  }
}

async function turnOff(actor, ipAddress) {
  const before = await State.read();
  if (before?.ending) {
    // Asked for once more: the judge that would have to be told is gone.
    await State.change({ ending: false });
    return;
  }
  if (!before?.on_since) throw refuse(404, 'not_on', 'Survival mode is off');
  refuseWhileAway(before);
  const audit = await EnrollmentService.transaction(async (client) => {
    await State.change({ on_since: null, ending: true, settings_hash: null, drill_until: null, phase: null }, client);
    // Nobody could read what it alone closed any more.
    await State.retire(before.server_key, client);
    await client.query('DELETE FROM stand_in_codes');
    await client.query('DELETE FROM stand_in_erasures');
    await AclEngine.bumpNetmap(client);
    return recordAuditEvent(
      client,
      event(actor, ipAddress, 'STAND_IN_OFF', `${actor.username} switched survival mode off`)
    );
  });
  forwardAuditEvent(audit);
  await State.read();
  await Calls.tellOff();
}

const newCode = () => {
  const letters = Array.from(crypto.randomBytes(24), (byte) => CODE_LETTERS[byte % 32]).join('');
  return letters.match(/.{4}/g).join('-');
};
/** As the stand-in counts them, however they were typed. */
const hashOfCode = (code) => Envelope.sha256(code.toLowerCase().replace(/[^0-9a-z]/g, ''));

/** The codes go to a stand-in that is ready to hear of them, or to nobody. */
function refuseCodes(row) {
  if (!row?.on_since) throw refuse(409, 'not_on', 'Survival mode is off');
  // The stand-in would not hear of them, and the old ones would be gone here.
  refuseWhileAway(row);
  if (row.drill_until || ['question', 'survival', 'return', 'closing'].includes(row.phase)) {
    throw refuse(409, 'stand_in_commands', 'New codes are made while this server is in command and no drill runs');
  }
}

/** New codes for the caller, in place of those before. They are shown once and only their hashes stay. */
async function makeCodes(actor, { proof, ipAddress }) {
  refuseCodes(await State.read());
  const codes = Array.from({ length: CODES }, newCode);
  await withProof(actor, proof, async (client) => {
    // Again, because switching off deletes the codes of all, and could have come in between.
    await client.query('SELECT 1 FROM stand_in FOR UPDATE');
    refuseCodes(await State.read(client));
    await client.query('DELETE FROM stand_in_codes WHERE user_id = $1', [actor.id]);
    await client.query('INSERT INTO stand_in_codes (sha256, user_id) SELECT UNNEST($1::text[]), $2', [
      codes.map(hashOfCode),
      actor.id
    ]);
    return event(actor, ipAddress, 'STAND_IN_CODES_MADE', `${actor.username} made new codes for survival mode`);
  });
  return codes;
}

/**
 * A drill in earnest: this server says nothing to the judge and to the stand-in for a while, as if it were dark, and goes on
 * working for the house. Everything else happens by itself.
 */
async function startDrill(actor, { proof, ipAddress }) {
  const row = await State.read();
  if (!row?.on_since) throw refuse(409, 'not_on', 'Survival mode is off');
  if (row.phase !== 'home' || !row.settings_hash || !row.box_at) {
    throw refuse(409, 'not_ready', 'The judge or the stand-in is not ready yet');
  }
  await withProof(actor, proof, async (client) => {
    await State.change({ drill_until: new Date(Date.now() + DRILL_MINUTES * MINUTE_MS) }, client);
    return event(actor, ipAddress, 'STAND_IN_DRILL', `${actor.username} began a drill of survival mode`);
  });
}

async function endDrill() {
  const { rowCount } = await getPgPool().query('UPDATE stand_in SET drill_until = NULL WHERE drill_until IS NOT NULL');
  await State.read();
  return rowCount > 0;
}

async function stopDrill(actor, ipAddress) {
  if (!(await endDrill())) throw refuse(404, 'no_drill', 'There is no drill');
  const message = `${actor.username} ended the drill of survival mode`;
  await logAuditEvent(event(actor, ipAddress, 'STAND_IN_DRILL_ENDED', message, { severity: 'info' }));
  await tick();
}

const known = (key) => key && { key, print: Envelope.printOf(key) };

/** For the page. Nothing in it opens anything. */
async function view(actor) {
  const row = await State.read();
  if (!row) return { on: false, prepared: false, telegram: Boolean(await telegramOf(actor.id)) };
  const pool = getPgPool();
  const sight = sightOf(actor);
  const seen = nodeVisibility(sight, {}, 1);
  const { rows: devices } = await pool.query(
    `SELECT COUNT(*)::int AS all, (COUNT(*) FILTER (WHERE $1 = ANY(n.node_capabilities)))::int AS able
       FROM nodes n ${seen.join}
      WHERE n.device_kind <> 'profile' AND NOT n.is_quarantined AND n.admission_hold IS NULL AND ${seen.where}`,
    [CAPABILITY, ...seen.params]
  );
  const { rows: codes } = await pool.query(
    'SELECT COUNT(*)::int AS left, MIN(created_at) AS made_at FROM stand_in_codes WHERE user_id = $1',
    [actor.id]
  );
  const heardSince = (at) => Boolean(startedAt && at && at >= startedAt);
  return {
    on: Boolean(row.on_since),
    prepared: true,
    on_since: row.on_since,
    home: known(row.home_key),
    stand_in: row.url && {
      url: row.url,
      ...known(row.server_key),
      heard_at: row.stand_in_heard_at,
      trouble: row.stand_in_trouble
    },
    judge: row.judge_url && {
      url: row.judge_url,
      ...known(row.judge_key),
      heard_at: row.judge_heard_at,
      trouble: row.judge_trouble
    },
    judge_still_on: row.ending,
    backup_days: row.backup_days,
    number: row.number,
    phase: row.phase,
    back_at: row.back_at,
    asked_since_start: heardSince(row.judge_heard_at) || heardSince(row.stand_in_heard_at),
    additions_wait: State.additionsWait(row),
    list: {
      missing: State.listMissing(row),
      trouble: row.list_trouble,
      left: row.list_trouble === 'other_judge' ? await List.namesOf(Calls.leftThere(), sight) : [],
      read: row.read_number === null ? null : { number: row.read_number, whole: row.read_whole }
    },
    box: { ready: Boolean(row.settings_hash), sent_at: row.box_at },
    drill_until: row.drill_until,
    // Off, it is the own chat that switching on asks for.
    telegram: Boolean(await telegramOf((row.on_since && row.chosen_by) || actor.id)),
    codes: codes[0],
    devices: devices[0],
    closed: await List.view(sight),
    held: await Held.view(sight)
  };
}

module.exports = {
  CAPABILITY,
  PATIENCE_MS,
  begin,
  isAsking,
  opened,
  tick,
  look,
  startSweeper,
  stopSweeper,
  prepare,
  turnOn,
  turnOff,
  makeCodes,
  hashOfCode,
  startDrill,
  stopDrill,
  lift: List.lift,
  decide: Held.decide,
  view
};
