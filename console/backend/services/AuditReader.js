'use strict';

/**
 * What of the log a reader is given (ADR 0098). No session gets an entry about something that is hidden from it, nor one about
 * the hidden passwords and the erasure they start but its person's own, nor anything that would show that entries were left
 * out: no number in the chain, no fingerprint, no count. The page says to everybody, always, that such entries are shown to
 * who has opened them.
 *
 * The whole log, with all of this, is a command on the server: scripts/export-log.js. Only what is told changes. The entries,
 * their chain and its check stay as they are.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db');
const { aboutHidden, namesOf } = require('./AuditNames');
const { NONE, sightOf } = require('./HiddenGroups');

/** `_` stands for itself. */
const UNTOLD_KINDS = ['DURESS\\_%', 'AUTH\\_STEGANO\\_%', 'VAULT\\_%'];

// The id is a running number too. One of this process is enough: it only tells the rows of a page apart.
const HANDLES = crypto.randomBytes(32);
const handleOf = (id) => crypto.createHmac('sha256', HANDLES).update(String(id)).digest('hex').slice(0, 24);

function detailsOf(entry) {
  const value = entry.metadata_json;
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    // Keep it rather than losing it: an audit record's metadata is evidence.
    return { unparsed: String(value) };
  }
}

/** An erasure says how much it took, of the hidden groups of others too. */
const withoutCounts = (entry) =>
  entry.event_type.startsWith('DURESS_')
    ? { ...entry, message: entry.message.replace(/\b\d+ (?=(hidden compartment|device|device key)\(s\))/g, '') }
    : entry;

/** Up to `limit` entries that `user` may be told of, from `where` and in this order; read until there are enough. */
async function read(user, { where = 'TRUE', params = [], order, limit }) {
  const sight = sightOf(user);
  const [kinds, person, place] = [1, 2, 3].map((more) => `$${params.length + more}`);
  const client = await getPgPool().connect();
  try {
    // One moment for the entries and for what is hidden.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const untold = await aboutHidden(client, sight);
    // What is older than the opening password would tell that there was another one before it.
    await client.query(
      `DECLARE entries NO SCROLL CURSOR FOR SELECT * FROM audit_events
        WHERE ${where} AND (event_type NOT LIKE ALL(${kinds}::text[])
               OR (${person}::text IN (actor_user_id, target_id)
                   AND created_at >= (SELECT u.hidden_place_since FROM users u
                                       WHERE u.id = ${person}::text AND u.hidden_place::text = ${place}::text)))
        ORDER BY ${order}`,
      [...params, UNTOLD_KINDS, user?.id ?? null, sight]
    );
    const found = [];
    while (found.length < limit) {
      const { rows } = await client.query(`FETCH ${Math.min(limit, 1000)} FROM entries`);
      if (rows.length === 0) break;
      found.push(...rows.filter((entry) => !untold(entry, detailsOf(entry))).map(withoutCounts));
    }
    await client.query('COMMIT');
    return found.slice(0, limit);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Whether an entry may leave the server by itself: whoever reads it there has opened nothing. */
async function maySend(entry) {
  if (/^(DURESS|AUTH_STEGANO|VAULT)_/.test(entry.event_type)) return false;
  return !(await aboutHidden(getPgPool(), NONE))(entry, detailsOf(entry));
}

/** The names of what the entries are about, by the id of the entry. */
const names = (user, entries, scope) => namesOf(entries, sightOf(user), scope, detailsOf);

/** The outcome of a check of the chain, without how many entries there are. */
function outcome(report) {
  if (!report) return report;
  const { valid, reason, integrity_profile } = report;
  return { valid, ...(reason ? { reason } : {}), ...(integrity_profile ? { integrity_profile } : {}) };
}

/** A signature over the newest entry, without which one that is. */
const checkpoint = ({ id, signature, public_key, created_at }) => ({
  id: handleOf(`checkpoint ${id}`),
  signature,
  public_key,
  created_at
});

/** A trial of a restore, without how much of everything there was. */
function recoveryProof(proof) {
  if (!proof) return proof;
  const told = ['id', 'proof_id', 'proof_type', 'status', 'verified_at', 'source_database', 'target_database'];
  told.push('execution_duration_ms', 'integrity_hash', 'comparison_scope', 'backup_restore_performed');
  return Object.fromEntries(told.filter((key) => key in proof).map((key) => [key, proof[key]]));
}

/** An entry as it goes into a file. */
function exported(entry) {
  const told = [
    'created_at',
    'event_type',
    'severity',
    'organization_id',
    'actor_user_id',
    'actor_username',
    'target_id'
  ];
  told.push('target_type', 'message', 'ip_address', 'user_agent');
  return { ...Object.fromEntries(told.map((key) => [key, entry[key]])), metadata_json: details(entry) };
}

/** What an entry has besides its sentence. The trial of a restore counts the entries. */
function details(entry) {
  const { eventsVerified, ...rest } = detailsOf(entry);
  return eventsVerified === undefined ? detailsOf(entry) : rest;
}

module.exports = { read, names, details, outcome, checkpoint, recoveryProof, exported, handleOf, maySend };
