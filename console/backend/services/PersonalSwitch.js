/**
 * The check-in of a person's own dead man's switch (ADR 0101), for the sign-in and for the module that runs the switches
 * (modules/nuke/NukeEngine.js).
 */

const CHECK_IN =
  "UPDATE dead_man_switch SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second'";

// The deadline of a person's switch that acts. It differs from the one that is shown only after a check-in that did not count.
const COUNTED = 'LEAST(dead_man_switch.counted_deadline_at, dead_man_switch.next_deadline_at)';

/**
 * Starts the time of a person's switch again, where one is on. `db` is the pool, or the transaction of a sign-in. Without
 * `counts` whoever forces a person to sign in sees the same new date, and the time that acts goes on (ADR 0101): nothing
 * may tell the two apart, no answer, no alert and no line in a log that is read.
 */
function checkInPersonal(db, userId, counts) {
  return db.query(
    `${CHECK_IN}, counted_deadline_at = CASE WHEN $2 THEN NULL ELSE ${COUNTED} END
      WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'active' RETURNING last_heartbeat_at`,
    [userId, counts]
  );
}

/**
 * What was made with something that does not count does not count either: else whoever forces a person would make a
 * password, a passkey or a link to the shared sign-in of their own and put the deadline off with it for ever. A passkey
 * has its own mark (passkeys.checks_in); these stand in users.does_not_count, by the name of their column or as SHARED.
 * As above: nothing may tell.
 */
const SHARED = 'shared_sign_in';

/** The SET clause for what is made anew. `made`: [name, whether it counts] of each; the names are ours, never a caller's. */
const marking = (made) =>
  `does_not_count = ${made.reduce(
    (list, [name, counts]) =>
      counts ? `array_remove(${list}, '${name}')` : `array_append(array_remove(${list}, '${name}'), '${name}')`,
    'does_not_count'
  )}`;

const countsFor = (user, name) => !user.does_not_count.includes(name);

module.exports = { CHECK_IN, COUNTED, SHARED, checkInPersonal, countsFor, marking };
