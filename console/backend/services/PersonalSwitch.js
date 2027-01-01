/**
 * The check-in of a person's own dead man's switch (ADR 0101), for the sign-in and for the module that runs the switches
 * (modules/nuke/NukeEngine.js).
 */
const crypto = require('crypto');

/**
 * A server from before ADR 0101 may run on this database for a while, after a way back. It knows neither the deadline that
 * acts nor the marks below, and what it leaves of them is old: believed, it would delete an account whose owner was there.
 * So each says by itself what it belongs to, and is void once that changed. For the deadline it is `kept`: the two times of
 * the row as this server wrote them last. The older one writes the first with every sweep, the second with every check-in.
 *
 * EVERY statement of ours that writes one of the two writes `kept` with it, or the deadline is silently void. Nothing may
 * tell that one was.
 */
const keeping = (updatedAt, lastHeartbeatAt) => `kept = ARRAY[${updatedAt}, ${lastHeartbeatAt}]`;

/** The deadline that acts where it is not the one that is shown, else NULL. An UPDATE judges the row as it was. */
const apart = (row = 'dead_man_switch') =>
  `CASE WHEN ${row}.kept = ARRAY[${row}.updated_at, ${row}.last_heartbeat_at] THEN ${row}.counted_deadline_at END`;

/** The deadline of a person's switch that acts. It differs from the one that is shown only after a check-in that did not count. */
const counted = (row = 'dead_man_switch') => `LEAST(${apart(row)}, ${row}.next_deadline_at)`;

const CHECK_IN = `UPDATE dead_man_switch SET last_heartbeat_at = NOW(),
    next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second', ${keeping('updated_at', 'NOW()')}`;

/**
 * Starts the time of a person's switch again, where one is on. `db` is the pool, or the transaction of a sign-in. Without
 * `counts` whoever forces a person to sign in sees the same new date, and the time that acts goes on (ADR 0101): nothing
 * may tell the two apart, no answer, no alert and no line in a log that is read.
 */
function checkInPersonal(db, userId, counts) {
  return db.query(
    `${CHECK_IN}, counted_deadline_at = CASE WHEN $2 THEN NULL ELSE ${counted()} END
      WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'active' RETURNING last_heartbeat_at`,
    [userId, counts]
  );
}

/** The day that acts on which a person's account is deleted: like the deadline of the switch it can differ from the one shown. */
const DELETION_DAY = 'LEAST(scheduled_deletion_at, kept_deletion_at)';

/**
 * Sets the day on which a person's account is deleted, or with null calls it off. Without `counts` the page shows just that, and
 * an earlier day that was set goes on: nothing may tell. Answers whether there was one to call off, as this caller sees it;
 * undefined when there is no such account. `deletion_writes` tells our writes from those of an older server (migration 171).
 */
async function setDeletionDay(db, userId, day, counts) {
  const { rows } = await db.query(
    `UPDATE users u SET scheduled_deletion_at = $2::timestamptz, deletion_writes = u.deletion_writes + 1,
            kept_deletion_at = CASE WHEN $3 THEN NULL ELSE before.acts END
       FROM (SELECT id, scheduled_deletion_at AS shown, ${DELETION_DAY} AS acts FROM users WHERE id = $1 FOR UPDATE) before
      WHERE u.id = before.id
      RETURNING (CASE WHEN $3 THEN before.acts ELSE before.shown END) IS NOT NULL AS was_set`,
    [userId, day, counts]
  );
  return rows[0]?.was_set;
}

/** The day as a session may see it: the one that acts where the session counts, else the one that is shown. */
async function deletionDayFor(db, userId, sessionId) {
  const { rows } = await db.query(
    `SELECT CASE WHEN COALESCE((SELECT checks_in FROM console_sessions WHERE id::text = $2), FALSE)
                 THEN ${DELETION_DAY} ELSE scheduled_deletion_at END AS day FROM users WHERE id = $1`,
    [userId, sessionId ?? '']
  );
  return rows[0]?.day ?? null;
}

/**
 * What was made with something that does not count does not count either: else whoever forces a person would make a
 * password, a passkey or a link to the shared sign-in of their own and put the deadline off with it for ever. A passkey
 * has its own mark (passkeys.checks_in); these stand in users.does_not_count, by the name of their column or as SHARED.
 * As above: nothing may tell.
 *
 * A mark carries a fingerprint of the value it marks, so what was made anew, by whatever server, is not marked. Nothing
 * hashes a password again at the sign-in. Whoever adds that must carry the mark over to the new hash.
 */
const SHARED = 'shared_sign_in';

function markOf(user, name) {
  const value =
    name === SHARED ? JSON.stringify([user.oidc_idp_id, user.oidc_sub, user.oidc_linked_at?.getTime()]) : user[name];
  return `${name}:${crypto.createHash('sha256').update(`${name}:${value}`).digest('hex')}`;
}

/** `user` holds does_not_count and the columns of what is asked about: without them it would count, and nobody would see. */
const countsFor = (user, name) => !user.does_not_count.includes(markOf(user, name));

/** After something was made anew, in the same transaction. `made`: [name, whether it counts] of each. */
async function mark(client, userId, made) {
  const { rows } = await client.query(
    `SELECT does_not_count, password_hash, password_hash_root, oidc_idp_id, oidc_sub, oidc_linked_at
       FROM users WHERE id = $1 FOR UPDATE`,
    [userId]
  );
  if (rows.length === 0) return;
  const others = rows[0].does_not_count.filter((entry) => !made.some(([name]) => entry.startsWith(`${name}:`)));
  const marks = made.filter(([, counts]) => !counts).map(([name]) => markOf(rows[0], name));
  await client.query('UPDATE users SET does_not_count = $2 WHERE id = $1', [userId, [...others, ...marks]]);
}

module.exports = {
  CHECK_IN,
  DELETION_DAY,
  SHARED,
  apart,
  checkInPersonal,
  counted,
  countsFor,
  deletionDayFor,
  keeping,
  mark,
  setDeletionDay
};
