/**
 * A member asks for something that no page of theirs lists (ADR 0053). Whether the network has it is never answered: an
 * administrator reads the words and gives an access, or says no.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');

const MAX_A_DAY = 10;
/** How long a no stands on the page of whoever asked. */
const TOLD_DAYS = 7;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** What waits, or the last no of late; null when there is neither. */
async function mine(organizationId, userId) {
  const { rows } = await getPgPool().query(
    `SELECT id, wanted, status, created_at FROM open_requests
      WHERE organization_id = $1 AND user_id = $2 ORDER BY created_at DESC, id LIMIT 1`,
    [organizationId, userId]
  );
  const last = rows[0];
  if (!last) return null;
  if (last.status === 'pending') return last;
  const old = Date.now() - new Date(last.created_at).getTime() > TOLD_DAYS * 24 * 60 * 60 * 1000;
  return last.status === 'denied' && !old ? last : null;
}

async function ask(organizationId, userId, { wanted, reason }) {
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('open-requests'), hashtext($1))", [userId]);
    const { rows: asked } = await client.query(
      `SELECT status = 'pending' AND organization_id = $2 AS waits FROM open_requests
        WHERE user_id = $1 AND (created_at > NOW() - INTERVAL '1 day' OR (status = 'pending' AND organization_id = $2))`,
      [userId, organizationId]
    );
    if (asked.some((r) => r.waits)) {
      throw refuse(409, 'already_asked', 'a request of yours is waiting already');
    }
    if (asked.length >= MAX_A_DAY) throw refuse(429, 'too_many_requests', 'too many requests; wait until tomorrow');
    const { rows } = await client.query(
      `INSERT INTO open_requests (id, organization_id, user_id, wanted, reason) VALUES ($1, $2, $3, $4, $5)
       RETURNING id, wanted, status, created_at`,
      [`orq-${crypto.randomUUID()}`, organizationId, userId, wanted, reason]
    );
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Ends the one of this person that waits, by its id or whichever it is. */
async function close(organizationId, { id = null, userId = null, status, by = null }, client = getPgPool()) {
  const { rows } = await client.query(
    `UPDATE open_requests SET status = $4, decided_by = $5, decided_at = NOW()
      WHERE organization_id = $1 AND ($2::text IS NULL OR id = $2) AND ($3::text IS NULL OR user_id = $3)
        AND ($2::text IS NOT NULL OR $3::text IS NOT NULL) AND status = 'pending'
      RETURNING id, user_id, wanted`,
    [organizationId, id, userId, status, by]
  );
  if (!rows[0]) throw refuse(404, 'no_such_request', 'no such request is waiting');
  return rows[0];
}

/** What waits for an administrator. `devices`: how many are known to be theirs, since without one no access opens anything. */
async function waiting(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT r.id, r.user_id, u.username, r.wanted, r.reason, r.created_at
       FROM open_requests r JOIN users u ON u.id = r.user_id
      WHERE r.organization_id = $1 AND r.status = 'pending' ORDER BY r.created_at, r.id`,
    [organizationId]
  );
  if (rows.length === 0) return [];
  const people = [...(await require('./DevicePersonService').peopleOf(organizationId)).values()];
  return rows.map((r) => ({ ...r, devices: people.filter((p) => p.person_id === r.user_id).length }));
}

module.exports = { MAX_A_DAY, TOLD_DAYS, mine, ask, close, waiting };
