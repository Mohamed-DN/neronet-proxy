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

module.exports = { CHECK_IN, COUNTED, checkInPersonal };
