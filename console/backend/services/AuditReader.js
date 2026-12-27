'use strict';

/**
 * What of the log a reader is given. Whoever has not opened the hidden groups gets no entry about something hidden, nor about
 * the hidden passwords and the erasure they start, and nothing that would show that entries were left out: no number in the
 * chain, no fingerprint, no count. The page says to everybody, always, that such entries are shown to who has opened them.
 *
 * Only what is told changes. The entries, their chain and its check stay as they are.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db');
const { aboutHidden, namesOf } = require('./AuditNames');

/** `_` stands for itself. */
const UNTOLD_KINDS = ['DURESS\\_%', 'AUTH\\_STEGANO\\_%', 'VAULT\\_%'];

const seesAll = (user) => (user?.compartment_access || user?.access_tier || 'standard') === 'root';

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

/** Up to `limit` entries that `user` may be told of, from `where` and in this order; read until there are enough. */
async function read(user, { where = 'TRUE', params = [], order, limit }) {
  const all = seesAll(user);
  const client = await getPgPool().connect();
  try {
    // One moment for the entries and for what is hidden.
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const untold = all ? () => false : await aboutHidden(client);
    const kinds = all ? '' : `AND event_type NOT LIKE ALL($${params.length + 1}::text[])`;
    await client.query(
      `DECLARE entries NO SCROLL CURSOR FOR SELECT * FROM audit_events WHERE ${where} ${kinds} ORDER BY ${order}`,
      all ? params : [...params, UNTOLD_KINDS]
    );
    const found = [];
    while (found.length < limit) {
      const { rows } = await client.query(`FETCH ${Math.min(limit, 1000)} FROM entries`);
      if (rows.length === 0) break;
      found.push(...rows.filter((entry) => !untold(entry, detailsOf(entry))));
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

/** The names of what the entries are about, by the id of the entry. */
const names = (user, entries, scope) => namesOf(entries, seesAll(user) ? 'root' : 'standard', scope, detailsOf);

/** The outcome of a check of the chain. How many entries there are is for who sees them all. */
function outcome(user, report) {
  if (seesAll(user) || !report) return report;
  const { valid, reason, integrity_profile } = report;
  return { valid, ...(reason ? { reason } : {}), ...(integrity_profile ? { integrity_profile } : {}) };
}

/** A signature over the newest entry, without which one that is. */
const checkpoint = (user, { id, signature, public_key, created_at, ...more }) =>
  seesAll(user)
    ? { id, signature, public_key, created_at, ...more }
    : { id: handleOf(`checkpoint ${id}`), signature, public_key, created_at };

/** A trial of a restore, without how much of everything there was. */
function recoveryProof(user, proof) {
  if (seesAll(user) || !proof) return proof;
  const told = ['id', 'proof_id', 'proof_type', 'status', 'verified_at', 'source_database', 'target_database'];
  told.push('execution_duration_ms', 'integrity_hash', 'comparison_scope', 'backup_restore_performed');
  return Object.fromEntries(told.filter((key) => key in proof).map((key) => [key, proof[key]]));
}

/** An entry as it goes into a file. */
function exported(user, entry) {
  if (seesAll(user)) return entry;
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
  return { ...Object.fromEntries(told.map((key) => [key, entry[key]])), metadata_json: details(user, entry) };
}

/** What an entry has besides its sentence. The trial of a restore counts the entries. */
function details(user, entry) {
  const { eventsVerified, ...rest } = detailsOf(entry);
  return seesAll(user) || eventsVerified === undefined ? detailsOf(entry) : rest;
}

module.exports = { read, names, details, outcome, checkpoint, recoveryProof, exported, seesAll, handleOf };
