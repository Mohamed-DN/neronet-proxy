/** What this server remembers of survival mode (ADR 0097): one row, with its secrets sealed. */
const { getPgPool, isPostgres, transaction } = require('../db/index');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const Envelope = require('./StandInEnvelope');

const SEALED_FOR = 'server:stand-in';
/** Longer than any grant may be. */
const MOST_AHEAD_MS = 90 * 60_000;
/** Everybody waits this much longer than the stand-in, which stops earlier by its own clock. */
const LATER_MS = 30_000;

/** Each of the two has its own, so that neither can spoil the one of the other. */
const COUNTERS = { judge: 'counter', stand_in: 'stand_in_counter' };
/** A year less than the judge allows (AHEAD in judge/src/rules.js), to go on from there. */
const MOST_CLOCK_AHEAD_MS = 99 * 365 * 86_400_000;

/** Two answers can arrive at once, and none of these ever goes back. */
const RISING = ['number', 'home_grant_number', 'running_number', 'people_number', 'away_number'];

/** The row as it was read last, for whoever cannot wait for the database. */
let last = null;

async function read(client = getPgPool()) {
  if (!isPostgres()) return null;
  const { rows } = await client.query('SELECT * FROM stand_in');
  const row = rows[0] ?? null;
  // A BIGINT comes as text.
  if (row) {
    for (const name of Object.keys(row)) {
      if (/(^|_)(number|counter|up_to)$/.test(name) && row[name] !== null) row[name] = Number(row[name]);
    }
  }
  if (client === getPgPool()) last = row;
  return row;
}

/**
 * `unread_number` is the first list that is not read to its end or not over, and only `readToEnd` raises it. A survival goes
 * into it as soon as it is heard of.
 */
async function change(fields, client = getPgPool()) {
  const names = Object.keys(fields);
  if (names.length === 0) return;
  const place = (name) => `$${names.indexOf(name) + 1}`;
  const sets = names
    .filter((name) => name !== 'unread_number')
    .map((name) => `${name} = ${RISING.includes(name) ? `GREATEST(${name}, ${place(name)}::bigint)` : place(name)}`);
  const numberOf = (name) => (names.includes(name) ? `${place(name)}::bigint` : 'NULL::bigint');
  if (['unread_number', 'running_number', 'read_number'].some((name) => names.includes(name))) {
    const next = `GREATEST(${numberOf('running_number')}, ${numberOf('read_number')})`;
    // LEAST and GREATEST leave out what is null.
    sets.push(
      `unread_number = LEAST(unread_number, ${numberOf('unread_number')},
                             CASE WHEN ${next} > COALESCE(running_number, 0) THEN ${next} END)`
    );
  }
  await client.query(`UPDATE stand_in SET ${sets.join(', ')}`, Object.values(fields));
}

/** This server itself read that list to its end, and it is over. `next` is the one after it that may not be, or null. */
async function readToEnd(number, next) {
  await getPgPool().query('UPDATE stand_in SET unread_number = $2 WHERE unread_number = $1', [number, next]);
}

/** What this stand-in alone closed is over for the devices. One that is used again is not told to them as retired. */
const retire = (key, client) =>
  client.query('UPDATE stand_in SET retired_keys = array_append(array_remove(retired_keys, $1), $1)', [key]);

const seal = (secrets) => CryptoShreddingService.wrapDEK(Buffer.from(JSON.stringify(secrets)), SEALED_FOR);

/** The secrets of the row. Sealed with a retiring key of the server, they are sealed again with the new. */
async function secretsOf(row) {
  const { dek, current } = CryptoShreddingService.unwrapDEK(row.secrets, SEALED_FOR);
  const secrets = JSON.parse(dek.toString());
  if (!current) {
    await getPgPool().query('UPDATE stand_in SET secrets = $1 WHERE secrets = $2', [seal(secrets), row.secrets]);
  }
  return secrets;
}

/** Makes the keys of this server once, because the other two have to know them before it is switched on. */
async function prepare() {
  const pair = Envelope.newPair();
  const secrets = { key: pair.privateKey, credentials: Envelope.newPair().privateKey };
  const { rowCount } = await getPgPool().query(
    'INSERT INTO stand_in (home_key, secrets) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [pair.publicKey, seal(secrets)]
  );
  return rowCount > 0;
}

/** What the devices show the stand-in, made anew: whatever somebody learned of the old ones opens nothing any more. */
async function newCredentials(row, client) {
  const secrets = await secretsOf(row);
  await change({ secrets: seal({ ...secrets, credentials: Envelope.newPair().privateKey }), box_at: null }, client);
}

/** A number for a signed request: the time in milliseconds, and higher than any before also when the clock went back. */
async function nextCounter(whose) {
  const name = COUNTERS[whose];
  const { rows } = await getPgPool().query(
    `UPDATE stand_in SET ${name} = GREATEST(${name} + 1, $1) RETURNING ${name} AS counter`,
    [Date.now()]
  );
  return Number(rows[0].counter);
}

/**
 * Goes on above what one of the two says it had counted to. Answers false, and changes nothing, for a number that no clock of
 * this server can have made: the judge would take none above it.
 */
async function raise(name, value, most) {
  if (!Number.isSafeInteger(value) || value < 0 || value > most) return false;
  await getPgPool().query(`UPDATE stand_in SET ${name} = GREATEST(${name}, $1::bigint)`, [value]);
  return true;
}
const raiseCounter = (whose, counter) => raise(COUNTERS[whose], counter, Date.now() + MOST_CLOCK_AHEAD_MS);
const raiseBoxNumber = (number) => raise('box_number', number, (Date.now() + MOST_CLOCK_AHEAD_MS) / 1000);

/** In seconds, so that it goes on above the last one also in a database that was restored. */
async function nextBoxNumber(client = getPgPool()) {
  const { rows } = await client.query(
    'UPDATE stand_in SET box_number = GREATEST(box_number + 1, $1) RETURNING box_number',
    [Math.floor(Date.now() / 1000)]
  );
  return Number(rows[0].box_number);
}

/** Whether the list of a stand-in that may be in command was not read to its end yet. */
const listMissing = (row) => Boolean(row?.running_number) && !(row.read_whole && row.read_number >= row.running_number);

/** Whether what adds somebody has to wait: a grant runs, and what the stand-in closed is not known here. */
const additionsWait = (row = last) =>
  Boolean(row?.on_since) && listMissing(row) && row.running_until !== null && row.running_until > new Date();

/** Whether this server should change nothing for a program now: a stand-in may be in command, or its list is unread. */
const mayBeElsewhere = (row) =>
  Boolean(row?.on_since) &&
  (['survival', 'return', 'closing'].includes(row.phase) ||
    listMissing(row) ||
    (row.running_until !== null && row.running_until > new Date()));

/**
 * Remembers a grant that the judge signed, of whatever age. Answers whether it is one, and throws for one that is none.
 */
async function rememberGrant(envelope) {
  const grant = await transaction((client) => rememberWith(client, envelope));
  // For whoever cannot wait for the database.
  await read();
  return grant;
}

async function rememberWith(client, envelope) {
  // The judge and the stand-in are heard at once: without this an older grant takes away what the newer one just said.
  await client.query('SELECT 1 FROM stand_in FOR UPDATE');
  const row = await read(client);
  const grant = Envelope.openGrant(envelope, row.judge_key);
  const { number, kind, server_key: server, not_after: until } = grant;
  if (kind === 'home') {
    if (server !== row.home_key) throw new Error('this grant is for somebody else');
    if (number > row.home_grant_number) {
      await change(
        {
          home_grant: JSON.stringify({ payload: envelope.payload, signature: envelope.signature }),
          home_grant_number: number,
          number,
          ...(number > row.running_number && { running_until: null })
        },
        client
      );
      await require('./AclEngine').bumpNetmap(client);
    }
    return grant;
  }
  if (server !== row.server_key) throw new Error('this grant is for somebody else');
  const fields = { number };
  if (kind === 'people' && number > (row.people_number ?? 0)) fields.people_number = number;
  if (number >= (row.running_number ?? 0)) {
    const same = number === row.running_number ? (row.running_until?.getTime() ?? 0) : 0;
    const ends = Math.min(until * 1000 + LATER_MS, Date.now() + MOST_AHEAD_MS);
    fields.running_number = number;
    fields.running_until = number > row.home_grant_number ? new Date(Math.max(same, ends)) : null;
  }
  if (number > (row.away_number ?? 0)) {
    // Before anything says that this server commands again.
    fields.away_number = number;
    fields.away_since = row.commanded_at ?? new Date(grant.issued_at * 1000);
  }
  await change(fields, client);
  return grant;
}

module.exports = {
  read,
  change,
  readToEnd,
  retire,
  seal,
  secretsOf,
  prepare,
  newCredentials,
  nextCounter,
  raiseCounter,
  raiseBoxNumber,
  nextBoxNumber,
  listMissing,
  additionsWait,
  mayBeElsewhere,
  rememberGrant
};
