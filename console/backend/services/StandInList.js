/**
 * The list of what the stand-in closed (ADR 0097): read here, applied once, and lifted by a person alone. It can only
 * close. What a blocked person made meanwhile waits (StandInHeld).
 */
const { getPgPool } = require('../db/index');
const AclEngine = require('./AclEngine');
const Envelope = require('./StandInEnvelope');
const EnrollmentService = require('./EnrollmentService');
const RevocationEngine = require('./RevocationEngine');
const State = require('./StandInState');
const StandInHeld = require('./StandInHeld');
const { forwardAuditEvent, recordAuditEvent } = require('../utils/audit');
const { publicKeyForms } = require('../utils/crypto');
const { NOT_A_JUDGEMENT } = require('../utils/quarantine');
const logger = require('../utils/logger');
const { retryDeadlock } = require('../utils/retryDeadlock');

const BLOCKED = 'closed in survival mode';
const BY = { id: null, username: 'survival mode' };
const MOST_KEYS = 1000;
/** As long as a device keeps a note at the most, and some days. */
const NOTES_DAYS = 100;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** One entry as it may be applied, or null for one that this version does not understand. */
function understood(entry) {
  const { n, kind, id, devices = [], at } = entry ?? {};
  if (!Number.isSafeInteger(at) || at < 0) return null;
  if (!Array.isArray(devices) || devices.length > MOST_KEYS || !devices.every(Envelope.isKey)) return null;
  if (kind === 'device' ? !Envelope.isKey(id) : kind !== 'person' || typeof id !== 'string' || !/^.{1,64}$/.test(id)) {
    return null;
  }
  return { n, kind, subject: id, keys: [...new Set(kind === 'device' ? [id, ...devices] : devices)], at };
}

/** The entries from 1 on, up to the first that is missing or not understood, and what is wrong with the rest. */
function readable({ last, entries, complete }) {
  const list = Array.isArray(entries) ? [...entries].sort((a, b) => (a?.n ?? 0) - (b?.n ?? 0)) : [];
  const good = [];
  for (const entry of list) {
    if (entry?.n !== good.length + 1) return { good, trouble: 'cut_short' };
    const one = understood(entry);
    if (!one) return { good, trouble: 'unknown_kind' };
    good.push(one);
  }
  const whole = complete === true && Array.isArray(entries) && last === good.length;
  return { good, trouble: whole ? null : 'cut_short' };
}

/** Blocks the device with this key as an administrator would. A key that is not known here must not come in later either. */
async function closeKey(client, afterCommit, key) {
  const { rows } = await client.query(
    `SELECT id FROM nodes WHERE public_key = ANY($1::text[])
      UNION SELECT n.id FROM node_key_history h JOIN nodes n ON n.id = h.node_id WHERE h.public_key_hex = $2`,
    [publicKeyForms(key), key]
  );
  if (rows.length === 0) {
    const { rowCount } = await client.query(
      `INSERT INTO removed_node_keys (public_key_hex, node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [key, `pk_${key.slice(0, 16)}`]
    );
    return { unknown: rowCount > 0 };
  }
  const blocked = [];
  for (const { id } of rows) {
    const { rowCount } = await client.query(
      `UPDATE nodes SET is_quarantined = TRUE, is_healthy = FALSE, quarantine_reason = $2, updated_at = NOW()
        WHERE id = $1 AND (NOT is_quarantined OR quarantine_reason IS NULL OR quarantine_reason = ANY($3::text[]))`,
      [id, BLOCKED, NOT_A_JUDGEMENT]
    );
    if (rowCount > 0) blocked.push(id);
    await RevocationEngine.revokeNodeKeys([id], { reason: `quarantine: ${BLOCKED}`, client });
    afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(id));
  }
  return { blocked };
}

/** Whether the account was blocked by this. One who was blocked before stays as they are. */
async function closePerson(client, afterCommit, userId) {
  const { rows } = await client.query('SELECT status FROM users WHERE id = $1 FOR UPDATE', [userId]);
  if (rows[0]?.status !== 'active') return false;
  // Also the last administrator: the way back is the command on the server.
  await require('./MemberStanding').suspendWithClient(client, afterCommit, userId, BY, 'suspended', {
    withoutHeir: true
  });
  const { rows: left } = await client.query(
    "SELECT 1 FROM users WHERE role = 'super-admin' AND status = 'active' LIMIT 1"
  );
  if (left.length === 0) {
    // Nobody is left who could read it on a page.
    logger.warn(
      '[STAND-IN] the last administrator was blocked in survival mode. The way back, on this server: node scripts/unlock-administrator.js <user name>'
    );
  }
  await client.query('UPDATE users SET blocked_in_organization_id = NULL, blocked_by_role = NULL WHERE id = $1', [
    userId
  ]);
  return true;
}

/**
 * Applies what is new in a list and remembers in the same transaction how far it was read. `envelope` must be by the
 * stand-in, `grant` is the word of the judge that came with it, and `asked` the number that the judge still misses, if this is
 * the answer to that. One from before the last list only adds what it closed.
 * Answers { number, up_to, whole, applied }, or null for a list that says nothing here.
 */
async function apply(envelope, grant = null, asked = null) {
  const before = await State.read();
  const list = Envelope.open('list', envelope, before.server_key);
  if (!Number.isSafeInteger(list.number) || list.number < 0) throw new Error('this is no list');
  // That of a stand-in that never stood in.
  if (list.number === 0) return null;
  const { good, trouble } = readable(list);
  const nothingNew = list.number === before.read_number && good.length <= before.read_up_to;
  if (nothingNew && !trouble && before.read_whole) {
    if (before.list_trouble) await State.change({ list_trouble: null });
    return { number: list.number, up_to: before.read_up_to, whole: true, applied: 0 };
  }

  const { audits, ...result } = await retryDeadlock(() =>
    EnrollmentService.transaction(async (client, afterCommit) => {
      await client.query('SELECT 1 FROM stand_in FOR UPDATE');
      const row = await State.read(client);
      const audits = [];
      // Closing counts only with the word of the judge that somebody asked for it.
      const allowed = list.number === row.people_number || (grant?.kind === 'people' && grant.number === list.number);
      // One without entries counts too, as read: so also its number has to be one that the judge gave.
      const given = [row.running_number, row.people_number, grant?.number, asked].includes(list.number);
      if (!allowed && (good.length > 0 || !given)) {
        const { rowCount } = await client.query('SELECT 1 FROM stand_in_entries WHERE number = $1 LIMIT 1', [
          list.number
        ]);
        if (rowCount === 0) {
          await State.change({ list_trouble: 'without_grant' }, client);
          return { number: list.number, up_to: 0, whole: false, applied: 0, audits };
        }
      }
      const { rows: known } = await client.query('SELECT n FROM stand_in_entries WHERE number = $1', [list.number]);
      const done = new Set(known.map((r) => Number(r.n)));
      const news = good.filter((entry) => !done.has(entry.n));
      const since = row.away_since;
      for (const entry of news) {
        const from = new Date(Math.min(since?.getTime() ?? Infinity, entry.at * 1000));
        const held = await StandInHeld.find(client, entry, from);
        const result = { blocked: [], unknown: [], account: false };
        for (const key of entry.keys) {
          const { blocked = [], unknown } = await closeKey(client, afterCommit, key);
          result.blocked.push(...blocked);
          if (unknown) result.unknown.push(key);
        }
        if (entry.kind === 'person') result.account = await closePerson(client, afterCommit, entry.subject);
        await client.query(
          `INSERT INTO stand_in_entries (number, n, kind, subject, keys, closed_at, node_ids, unknown_keys, blocked_account)
           VALUES ($1, $2, $3, $4, $5, to_timestamp($6), $7, $8, $9)`,
          [
            list.number,
            entry.n,
            entry.kind,
            entry.subject,
            entry.keys,
            entry.at,
            result.blocked,
            result.unknown,
            result.account
          ]
        );
        const waiting = await StandInHeld.hold(client, afterCommit, { number: list.number, n: entry.n }, held);
        audits.push({
          eventType: 'STAND_IN_CLOSED',
          severity: 'warn',
          actorUsername: BY.username,
          targetId: entry.kind === 'person' ? entry.subject : (result.blocked[0] ?? entry.subject),
          targetType: entry.kind === 'person' ? 'user' : 'node',
          message: `Closed in survival mode and now here: ${entry.kind} ${entry.subject}, ${waiting} things made meanwhile wait`,
          metadata: { number: list.number, n: entry.n, devices: result.blocked, held: waiting }
        });
      }
      const upTo = good.length;
      if (list.number < (row.read_number ?? 0)) {
        if (news.length > 0) await AclEngine.bumpNetmap(client);
        const rows = [];
        for (const event of audits) rows.push(await recordAuditEvent(client, event));
        return { number: list.number, up_to: upTo, whole: trouble === null, applied: news.length, audits: rows };
      }
      const same = row.read_number === list.number;
      const fields = {
        read_number: list.number,
        read_up_to: same ? Math.max(upTo, row.read_up_to) : upTo,
        read_whole: trouble === null,
        list_trouble: trouble
      };
      const moved = !same || fields.read_up_to !== row.read_up_to;
      await State.change(fields, client);
      // The devices are told how far it was read.
      if (moved || news.length > 0) await AclEngine.bumpNetmap(client);
      const rows = [];
      for (const event of audits) rows.push(await recordAuditEvent(client, event));
      return {
        number: list.number,
        up_to: fields.read_up_to,
        whole: fields.read_whole,
        applied: news.length,
        audits: rows
      };
    })
  );
  audits.forEach(forwardAuditEvent);
  await State.read();
  return result;
}

/** What was lifted, for the devices: they keep what a stand-in closed for as long as a backup without it may exist. */
async function lifted() {
  const { rows } = await getPgPool().query(
    `SELECT number, n FROM stand_in_entries
      WHERE lifted_at IS NOT NULL AND applied_at > NOW() - INTERVAL '${NOTES_DAYS} days' ORDER BY number, n`
  );
  return rows.map((r) => ({ number: Number(r.number), n: Number(r.n) }));
}

/** Takes back one entry, by its number. What another entry closed as well stays closed. */
async function lift(number, n, actor, ipAddress) {
  const audit = await EnrollmentService.transaction(async (client, afterCommit) => {
    const { rows } = await client.query('SELECT * FROM stand_in_entries WHERE number = $1 AND n = $2 FOR UPDATE', [
      number,
      n
    ]);
    const entry = rows[0];
    if (!entry) throw refuse(404, 'no_such_entry', 'There is no such entry');
    if (entry.lifted_at) throw refuse(409, 'already_lifted', 'This was already lifted');
    await client.query('UPDATE stand_in_entries SET lifted_at = NOW(), lifted_by = $3 WHERE number = $1 AND n = $2', [
      number,
      n,
      actor.id
    ]);
    const { rows: others } = await client.query(
      'SELECT kind, subject, keys FROM stand_in_entries WHERE lifted_at IS NULL'
    );
    const stillClosed = new Set(others.flatMap((o) => o.keys));
    const { rows: devices } = await client.query(
      'SELECT id FROM nodes WHERE id = ANY($1::text[]) AND is_quarantined AND quarantine_reason = $2 FOR UPDATE',
      [
        await ofKeys(
          client,
          entry.keys.filter((key) => !stillClosed.has(key))
        ),
        BLOCKED
      ]
    );
    for (const { id } of devices) {
      // One that also waits for an approval goes on waiting (migration 070).
      await client.query(
        `UPDATE nodes SET is_quarantined = FALSE, is_healthy = TRUE, quarantine_reason = NULL, updated_at = NOW() WHERE id = $1`,
        [id]
      );
      await client.query("DELETE FROM revoked_keys WHERE node_id = $1 AND reason LIKE 'quarantine:%'", [id]);
      afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(id));
    }
    await client.query('DELETE FROM removed_node_keys WHERE public_key_hex = ANY($1::text[])', [
      entry.unknown_keys.filter((key) => !stillClosed.has(key))
    ]);
    if (entry.kind === 'person' && !others.some((o) => o.kind === 'person' && o.subject === entry.subject)) {
      const { rows: closed } = await client.query(
        'SELECT 1 FROM stand_in_entries WHERE kind = $1 AND subject = $2 AND blocked_account LIMIT 1',
        ['person', entry.subject]
      );
      if (closed.length > 0) {
        // Nothing else of theirs comes back by itself, as after an ordinary block.
        await client.query(
          `UPDATE users SET status = 'active', updated_at = NOW()
            WHERE id = $1 AND status = 'suspended' AND blocked_in_organization_id IS NULL`,
          [entry.subject]
        );
      }
    }
    await AclEngine.bumpEpoch('acl', client);
    return recordAuditEvent(client, {
      eventType: 'STAND_IN_LIFTED',
      severity: 'warn',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: devices[0]?.id ?? entry.subject,
      targetType: entry.kind === 'person' ? 'user' : 'node',
      message: `${actor.username} lifted what survival mode closed: ${entry.kind} ${entry.subject}`,
      metadata: { number, n },
      ipAddress
    });
  });
  forwardAuditEvent(audit);
}

/** The devices that have one of these keys, or had one before they changed it. */
async function ofKeys(client, keys) {
  const { rows } = await client.query(
    `SELECT id FROM nodes WHERE public_key = ANY($1::text[])
      UNION SELECT node_id FROM node_key_history WHERE public_key_hex = ANY($2::text[])`,
    [keys.flatMap(publicKeyForms), keys]
  );
  return rows.map((r) => r.id);
}

/** For the page: what was closed, newest first, with the names of today. Hidden devices only for who has opened them. */
async function view(seesHidden) {
  const { rows } = await getPgPool().query(
    `SELECT e.number::int, e.n::int, e.kind, e.closed_at, e.applied_at, e.lifted_at, u.username AS person,
            ARRAY(SELECT COALESCE(n.name, n.id) FROM nodes n
                    LEFT JOIN compartments c ON c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))
                   WHERE n.id = ANY(e.node_ids) AND ($1 OR COALESCE(c.is_hidden, FALSE) = FALSE) ORDER BY 1) AS devices,
            CARDINALITY(e.unknown_keys) AS unknown
       FROM stand_in_entries e LEFT JOIN users u ON e.kind = 'person' AND u.id = e.subject
      ORDER BY e.number DESC, e.n DESC LIMIT 500`,
    [seesHidden]
  );
  return rows;
}

module.exports = { BLOCKED, BY, apply, readable, lift, lifted, view };
