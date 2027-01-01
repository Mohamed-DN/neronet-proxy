/**
 * What this server asks the judge and the stand-in (ADR 0097), and what it makes of the answers. Nothing goes out while
 * survival mode is off.
 */
const crypto = require('node:crypto');
const { getPgPool } = require('../db/index');
const Box = require('./StandInBox');
const Envelope = require('./StandInEnvelope');
const List = require('./StandInList');
const State = require('./StandInState');
const { telegramOf } = require('./StandInTelegram');
const logger = require('../utils/logger');
const { readAnswer } = require('../utils/readAnswer');

const TIMEOUT_MS = 10_000;
const MOST_BYTES = 4 * 1024 * 1024;

let fetch = null;

/** Asks one of the two: { status, body }. Throws when there is no answer that can be read. */
async function ask(base, method, path, envelope, timeoutMs = TIMEOUT_MS) {
  const res = await (fetch ?? globalThis.fetch)(`${base}${path}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(envelope)
  });
  const text = await readAnswer(res, MOST_BYTES);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    if (res.ok) throw new Error('its answer is none');
  }
  return { status: res.status, body: body !== null && typeof body === 'object' ? body : {} };
}

/** As the stand-in's own -check: less than this means that its renewal has failed for weeks. */
const CERTIFICATE_LEFT_MS = 14 * 86_400_000;
let certificateEnds = null;

/** The stand-in answered. The one thing that can still be wrong is its certificate, which has to last until home is dark. */
const answered = () => ({
  stand_in_heard_at: new Date(),
  stand_in_trouble:
    certificateEnds !== null && certificateEnds - Date.now() < CERTIFICATE_LEFT_MS ? 'certificate_ends' : null
});

/** What is wrong with one of the two, for the page. A word, because the reason of a failed request can hold an address. */
const isChallenge = (value) => typeof value === 'string' && /^[0-9a-f]{32,64}$/.test(value);
const troubleOf = (status) => (status === 401 || status === 403 ? 'refuses' : 'answers_wrong');

async function askJudge(event, fields, timeoutMs, again = true) {
  const row = await State.read();
  const { key } = await State.secretsOf(row);
  const request = { from: 'home', counter: await State.nextCounter('judge'), event, ...fields };
  let answer;
  try {
    answer = await ask(row.judge_url, 'POST', '/v1/request', Envelope.sign('judge-request', request, key), timeoutMs);
  } catch {
    await State.change({ judge_trouble: 'silent' });
    return null;
  }
  if (again && answer.status === 409 && (await State.raiseCounter('judge', answer.body?.counter))) {
    // This server's clock went back, or its database did.
    return askJudge(event, fields, timeoutMs, false);
  }
  if (again && answer.status === 409 && event === 'setup' && isChallenge(answer.body?.challenge)) {
    return askJudge(event, { ...fields, challenge: answer.body.challenge }, timeoutMs, false);
  }
  if (answer.status !== 200) {
    await State.change({ judge_trouble: troubleOf(answer.status) });
    logger.warn(`[STAND-IN] the judge answers ${event} with ${answer.status}`);
    return { refused: answer.status };
  }
  return answer.body;
}

const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const PHASES = ['home', 'question', 'survival', 'return', 'closing', 'lost'];

/** Takes in what the judge says of the state of things. Answers the row afterwards. */
async function takeJudge(body) {
  if (body.grant) {
    try {
      await State.rememberGrant(body.grant);
    } catch (err) {
      await State.change({ judge_trouble: 'answers_wrong' });
      logger.warn(`[STAND-IN] the grant of the judge does not count: ${err.message}`);
      return null;
    }
  }
  const row = await State.read();
  const phase = body.lost === true ? 'lost' : body.phase;
  if (!PHASES.includes(phase)) {
    await State.change({ judge_trouble: 'answers_wrong' });
    return null;
  }
  const unread = whole(body.unread);
  wanted = unread;
  const oldest = body.oldest_unread === undefined ? unread : whole(body.oldest_unread);
  // A judge from before this word says it only while this server commands.
  if (body.oldest_unread !== undefined || phase === 'home') heard = true;
  const fields = {
    phase,
    judge_heard_at: new Date(),
    judge_trouble: null,
    number: whole(body.number) ?? 0,
    back_at: whole(body.back_at) ? new Date(body.back_at * 1000) : null,
    // That it knows of none says nothing: it may have forgotten.
    ...(oldest && { unread_number: oldest })
  };
  // The judge gave command back while nobody here had heard that it was gone.
  if (unread && unread > (row.away_number ?? 0)) {
    fields.away_number = unread;
    fields.away_since = row.commanded_at ?? row.on_since;
  }
  if (unread && unread >= (row.running_number ?? 0)) fields.running_number = unread;
  // The settings are there no more.
  if (phase === 'lost') fields.settings_hash = null;
  await State.change(fields);
  const after = await State.read();
  if (body.commands === true && phase === 'home' && !State.listMissing(after)) {
    await State.change({ commanded_at: new Date() });
    await forgetCodes(after);
  }
  return State.read();
}

/** What was used of the codes is not in the list. Once the stand-in could ask for them they count no more. */
async function forgetCodes(row) {
  if (!row.people_number || row.people_number <= row.codes_number) return;
  await getPgPool().query('DELETE FROM stand_in_codes');
  await State.change({ codes_number: row.people_number });
}

/** The number of a list that the judge still counts as unread, and whether the stand-in said that its last one has ended. */
let wanted = null;
let ended = null;
/** Whether the judge has said since the start what it counts as unread in any phase. */
let heard = false;

/** Says that this server is there. Answers the row with what the judge said, null when it said nothing of use. */
async function hello(timeoutMs) {
  const row = await State.read();
  // One that could not be read to its end is not read: this server must not get command back by itself.
  const stopped = ended === row.read_number;
  const read = row.read_whole ? { number: row.read_number, up_to: row.read_up_to, ...(stopped && { stopped }) } : null;
  const body = await askJudge('hello', { number: row.number, read }, timeoutMs);
  if (!body || body.refused) return null;
  return takeJudge(body);
}

/**
 * Reads the list of a survival before the last one that this server or the judge still misses: home was away again before it
 * had read that. The judge hears of it at once if it asked, because it is told otherwise only of the last list.
 */
async function readEarlier(timeoutMs) {
  const row = await State.read();
  const asked = wanted;
  const number = row.unread_number ?? asked;
  if (!number || !row.read_number || number >= row.read_number) return false;
  const answer = await readList(timeoutMs, number);
  if (!answer?.list?.whole || answer.list.number !== number) return false;
  if (number !== asked) return true;
  const read = { number, up_to: answer.list.up_to, stopped: answer.stopped };
  const body = await askJudge('hello', { number: row.number, read }, timeoutMs);
  if (body && !body.refused) await takeJudge(body);
  return true;
}

/**
 * Asks the stand-in for its list, the last one or that of `number`, and applies it. Answers { standingIn, stopped, list },
 * null when there is no answer.
 */
async function readList(timeoutMs, number, again = true) {
  const row = await State.read();
  const { key } = await State.secretsOf(row);
  const request = Envelope.sign(
    'standin-request',
    { counter: await State.nextCounter('stand_in'), want: 'list', number },
    key
  );
  let answer;
  try {
    answer = await ask(row.url, 'POST', '/v1/list', request, timeoutMs);
  } catch {
    await State.change({ stand_in_trouble: 'silent' });
    return null;
  }
  if (again && answer.status === 409 && (await State.raiseCounter('stand_in', answer.body?.counter))) {
    return readList(timeoutMs, number, false);
  }
  if (answer.status !== 200) {
    await State.change({ stand_in_trouble: troubleOf(answer.status) });
    return null;
  }
  const { body } = answer;
  let list = null;
  try {
    const old = await ofAnotherJudge(body, row);
    const grant = body.grant && !old ? await State.rememberGrant(body.grant) : null;
    if (body.list && !old) list = await List.apply(body.list, grant, number);
    if (list && !number) ended = body.stopped === true ? list.number : null;
    if (list?.whole) await settle(list.number, body, row);
  } catch (err) {
    // Nothing of it was applied, or all of it: it is one transaction.
    await State.change({ stand_in_trouble: 'answers_wrong' });
    logger.warn(`[STAND-IN] its list does not count: ${err.message}`);
    return { standingIn: body.standing_in === true, stopped: body.stopped === true, list: null };
  }
  certificateEnds = Number.isSafeInteger(body.certificate_ends) ? body.certificate_ends * 1000 : null;
  await State.change(answered());
  return { standingIn: body.standing_in === true, stopped: body.stopped === true, list };
}

/** Takes a list that was read whole off what is missing, once nothing more can come into it. */
async function settle(number, body, row) {
  const later = (Array.isArray(body.numbers) ? body.numbers : []).filter((one) => whole(one) > number);
  // The stand-in goes on until it hears that command is here again.
  const gaveBack = row.home_grant_number > number && body.standing_in === false;
  if (body.stopped !== true && later.length === 0 && !gaveBack) return;
  const { read_number: last, running_number: running } = await State.read();
  const next = [...later, last].filter((one) => one > number && one <= last && one !== ended);
  // One that the judge gave meanwhile, and that the stand-in does not name yet.
  if (running > last) next.push(running);
  await State.readToEnd(number, next.length > 0 ? Math.min(...next) : null);
}

/** What the stand-in closed for a judge that is gone, and nobody here read. */
let leftThere = [];

/**
 * Whether the list is one from before the judge was changed: nothing here can say that somebody asked for what it closed. The
 * stand-in keeps that closed, and the page says so unless this server had read it. It may also never have heard of that
 * survival, when the judge lost its memory before this server was back: then only the entries tell.
 */
async function ofAnotherJudge({ list, grant }, row) {
  const known = (type, envelope, key) => {
    try {
      return Envelope.open(type, envelope, key);
    } catch {
      return null;
    }
  };
  const theirs = list && grant ? known('list', list, row.server_key) : null;
  const number = theirs?.number;
  if (!number || number >= (row.running_number ?? row.number) || known('grant', grant, row.judge_key)) return false;
  const news = await List.newsOf(theirs);
  if (number === row.unread_number || news.length > 0) {
    leftThere = news;
    // Until it is settled it is unread, so that the stand-in gets no box that says that it is over.
    await State.change({ unread_number: number, list_trouble: 'other_judge' });
  }
  return true;
}

/** What the judge is given once, and again after every change of it. Null while there is nobody to write to. */
async function settingsOf(row) {
  const telegram = row.chosen_by && (await telegramOf(row.chosen_by));
  if (!telegram) return null;
  const { token, chat, person, language } = telegram;
  const settings = { standin_key: row.server_key, bot_token: token, chat, person, language };
  return { settings, hash: Envelope.sha256(JSON.stringify(settings)) };
}

/**
 * Gives the judge the settings when it does not have these, with new halves of the keys of the box. Until it has said yes
 * nothing is sealed with them: the stand-in keeps the box that it can open.
 */
async function setup(timeoutMs) {
  const row = await State.read();
  if (!['home', 'lost'].includes(row.phase)) return false;
  const wanted = await settingsOf(row);
  if (!wanted) {
    // The judge goes on with what it has.
    await State.change({ judge_trouble: 'nobody_to_write_to' });
    return false;
  }
  const erased = await lastErasure();
  if (wanted.hash === row.settings_hash && !erased) return false;
  const shares = Envelope.newShares();
  const { settings, hash } = wanted;
  const boxNumber = await State.nextBoxNumber();
  // Also when the answer is lost on the way, the old halves may be worth nothing already.
  await State.change({ settings_hash: null });
  const body = await askJudge(
    'setup',
    {
      number: row.number,
      settings: {
        ...settings,
        share_network: shares.judge.network,
        share_people: shares.judge.people,
        box_number: boxNumber
      }
    },
    timeoutMs
  );
  if (!body || body.refused) return false;
  const secrets = await State.secretsOf(row);
  await State.change({ secrets: State.seal({ ...secrets, shares }), settings_hash: hash, judge_trouble: null });
  renewedAfter = erased;
  if (body.phase || body.lost) await takeJudge({ ...body, lost: false });
  else if (body.grant) await State.rememberGrant(body.grant);
  await State.read();
  return true;
}

let sentDigest = null;
let sentAt = 0;

/** The last person or group that was erased since the stand-in last lost its older boxes, and the one before the halves. */
let renewedAfter = null;
async function lastErasure() {
  const { rows } = await getPgPool().query('SELECT MAX(id)::text AS id FROM stand_in_erasures');
  return rows[0].id;
}

/** Sends the box, unless `onlyIfChanged` and the stand-in has the same already. Answers whether the stand-in has it now. */
async function sendBox({ onlyIfChanged = false, timeoutMs, again = true } = {}) {
  const row = await State.read();
  if (!row?.on_since || !row.settings_hash) return false;
  // Until the judge was heard the stand-in keeps the box it has: a number that is too high would make it forget.
  if (!heard) return false;
  const secrets = await State.secretsOf(row);
  if (!secrets.shares) return false;
  const content = await Box.contentOf({
    home: secrets.key,
    credentials: secrets.credentials,
    backupDays: row.backup_days
  });
  // Below this number the stand-in keeps what it closed, also in the next survival. One that was not read is not over.
  const read = State.listMissing(row) ? row.running_number : row.number;
  // The last list may be read while an earlier one is not, or while more can still come into it.
  const survivalNumber = Math.min(read, row.unread_number ?? read);
  // Somebody was erased: no box with them stays there. With the new halves (see setup) a copy opens no more either.
  const erased = await lastErasure();
  const digest = `${row.settings_hash}/${survivalNumber}/${erased}/${content.digest}`;
  if (onlyIfChanged && digest === sentDigest) return true;
  const number = await State.nextBoxNumber();
  const payload = Box.payloadOf(content, {
    number,
    shares: secrets.shares,
    backupDays: row.backup_days,
    survivalNumber
  });
  if (erased) payload.erase = true;
  sentDigest = null;
  let status, body;
  try {
    ({ status, body } = await ask(row.url, 'PUT', '/v1/box', Envelope.sign('box', payload, secrets.key), timeoutMs));
  } catch {
    await State.change({ stand_in_trouble: 'silent' });
    return false;
  }
  if (again && status === 409 && (await State.raiseBoxNumber(body?.number))) {
    return sendBox({ timeoutMs, again: false });
  }
  if (status < 200 || status > 299) {
    await State.change({ stand_in_trouble: troubleOf(status) });
    logger.warn(`[STAND-IN] it answers the box with ${status}`);
    return false;
  }
  sentDigest = digest;
  sentAt = Date.now();
  await State.change({ box_at: new Date(), ...answered() });
  if (renewedAfter) {
    await getPgPool().query('DELETE FROM stand_in_erasures WHERE id <= $1', [renewedAfter]);
    renewedAfter = null;
  }
  return true;
}

/**
 * Tells the judge that it is off. Only falling silent would look like a dark house, and the stand-in would take over. A judge
 * that does not know the word is given halves of keys that nobody else gets: no box can be opened with them.
 */
async function tellOff(timeoutMs) {
  const row = await State.read();
  if (!row?.ending) return true;
  const body = await askJudge('off', { number: row.number }, timeoutMs);
  if (body && !body.refused) {
    await State.change({ ending: false, judge_trouble: null });
    return true;
  }
  if ([400, 404, 422].includes(body?.refused)) {
    const wanted = await settingsOf(row);
    const half = () => crypto.randomBytes(32).toString('hex');
    if (!wanted) return false;
    const settings = { ...wanted.settings, share_network: half(), share_people: half() };
    const fields = { number: row.number, settings: { ...settings, box_number: await State.nextBoxNumber() } };
    const done = await askJudge('setup', fields, timeoutMs);
    if (done && !done.refused) {
      await State.change({ ending: false, judge_trouble: null });
      return true;
    }
  }
  return false;
}

/**
 * Before everything on this server is erased: the stand-in gets an empty box in place of what it has, and the judge hears that
 * it is off. Neither may hold the erasure up.
 */
async function emptyBeforeErasure(timeoutMs = 5000) {
  const row = await State.read();
  if (!row?.on_since) return;
  const { key, shares } = await State.secretsOf(row);
  await State.change({ on_since: null, ending: true });
  const box = async () => {
    const nothing = { network: { nodes: [] }, people: { codes: [], people: [], devices: [] }, relayKeys: [] };
    const content = { ...nothing, madeAt: Math.floor(Date.now() / 1000) };
    const about = { number: await State.nextBoxNumber(), backupDays: row.backup_days, survivalNumber: row.number };
    const payload = { ...Box.payloadOf(content, { ...about, shares: shares ?? Envelope.newShares() }), erase: true };
    const { status } = await ask(row.url, 'PUT', '/v1/box', Envelope.sign('box', payload, key), timeoutMs);
    if (status > 299) throw new Error(`the stand-in answers the empty box with ${status}`);
  };
  const results = await Promise.allSettled([box(), tellOff(timeoutMs)]);
  for (const { reason } of results) if (reason) logger.warn(`[STAND-IN] ${reason.message}`);
}

/** The part of the map for a device that knows a stand-in, or undefined. From the database alone, like the rest of it. */
async function netmapPart(nodeId) {
  const row = await State.read();
  // Without a grant of its own this server could not say which later ones are newer.
  if (!row?.on_since || !row.home_grant) return undefined;
  const { credentials } = await State.secretsOf(row);
  const lifted = await List.lifted();
  // One that is used again keeps what it closed.
  const retired = row.retired_keys.filter((key) => key !== row.server_key);
  return {
    url: row.url,
    server_key: row.server_key,
    judge_key: row.judge_key,
    home_key: row.home_key,
    credential: Envelope.credentialOf(credentials, nodeId),
    grant: JSON.parse(row.home_grant),
    read: row.read_number === null ? null : { number: row.read_number, up_to: row.read_up_to },
    ...(lifted.length > 0 && { lifted }),
    ...(retired.length > 0 && { retired }),
    backup_days: row.backup_days
  };
}

/** While it is off, for the devices that hold something of an earlier time: what is over, and what somebody lifted here. */
async function netmapOver() {
  const row = await State.read();
  if (!row || row.on_since || row.retired_keys.length === 0) return undefined;
  return { retired: row.retired_keys, lifted: await List.lifted(), backup_days: row.backup_days };
}

/** What has to have changed before another box is worth making. */
async function fingerprint() {
  const { rows } = await getPgPool().query(
    `SELECT (SELECT epoch FROM mesh_epochs WHERE name = 'netmap') AS map,
            (SELECT md5(string_agg(concat_ws('/', id, username, role, status), ',' ORDER BY id)) FROM users) AS people,
            (SELECT md5(string_agg(sha256, ',' ORDER BY sha256)) FROM stand_in_codes) AS codes,
            (SELECT MAX(id) FROM stand_in_erasures) AS erased,
            (SELECT concat_ws('/', settings_hash, number, read_number, read_whole, unread_number) FROM stand_in) AS settings`
  );
  return JSON.stringify(rows[0]);
}

module.exports = {
  hello,
  readList,
  readEarlier,
  setup,
  sendBox,
  tellOff,
  emptyBeforeErasure,
  settingsOf,
  netmapPart,
  netmapOver,
  fingerprint,
  leftThere: () => leftThere,
  boxAge: () => Date.now() - sentAt,
  setFetch(replacement) {
    fetch = replacement;
    sentDigest = null;
    sentAt = 0;
    certificateEnds = null;
    wanted = null;
    ended = null;
    heard = false;
    leftThere = [];
  }
};
