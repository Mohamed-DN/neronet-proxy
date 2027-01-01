/**
 * Keys for other programs (ADR 0084): made by who runs an organisation, shown once, and at an end after a year at most.
 * What a key opens is in routes/connect.js and services/ConnectAnswers.js, and nowhere else.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const { nodeVisibility } = require('./FleetVisibility');
const { recordAuditEvent, forwardAuditEvent, logAuditEvent } = require('../utils/audit');

const CAN = ['devices', 'services', 'alerts', 'wake', 'tell'];
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const MAX_KEYS = 20;
/** Ended keys are shown for as long, so that somebody finds out why a program stopped. */
const SHOWN_DAYS = 30;
/** The fixed start lets a scanner of leaked secrets find one. */
const FORM = /^nnk_[A-Za-z0-9_-]{43}$/;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (key) => crypto.createHash('sha256').update(key).digest('hex');

const WORKS = 'k.ended_at IS NULL AND k.expires_at > NOW()';

/**
 * The key a program sent, or null: whatever is wrong with it, nobody is told what. The maker is looked at each time, beside
 * the triggers of migration 133.
 */
async function find(key) {
  if (typeof key !== 'string' || !FORM.test(key)) return null;
  const { rows } = await getPgPool().query(
    `SELECT k.id, k.name, k.organization_id, k.can, k.wake_service_id, k.tell_bot_id,
            EXISTS (SELECT 1 FROM bots b WHERE b.id = k.tell_bot_id AND b.token IS NULL) AS tells_through_home,
            k.last_used_on IS DISTINCT FROM CURRENT_DATE AS first_today
       FROM connect_keys k WHERE k.key_hash = $1 AND ${WORKS} AND runs_organisation(k.created_by, k.organization_id)`,
    [hashOf(key)]
  );
  if (!rows[0]) return null;
  const { first_today: firstToday, ...found } = rows[0];
  if (firstToday) {
    await getPgPool().query('UPDATE connect_keys SET last_used_on = CURRENT_DATE WHERE id = $1', [found.id]);
  }
  return found;
}

/** For the page: the keys that work and those that ended lately. Never anything of the secret. */
async function list(organizationId, { sight }) {
  const seen = nodeVisibility(sight, {}, 1);
  const { rows } = await getPgPool().query(
    `SELECT k.id, k.name, k.can, k.created_at, k.expires_at, k.last_used_on::text, u.username AS made_by,
            COALESCE(k.ended_at, CASE WHEN k.expires_at <= NOW() THEN k.expires_at END) AS ended_at,
            COALESCE(k.ended_why, CASE WHEN k.expires_at <= NOW() THEN 'time' END) AS ended_why,
            CASE WHEN n.id IS NOT NULL AND ${seen.where} THEN s.name END AS wakes, b.name AS bot
       FROM connect_keys k LEFT JOIN users u ON u.id = k.created_by
            LEFT JOIN services s ON s.id = k.wake_service_id LEFT JOIN nodes n ON n.id = s.node_id ${seen.join}
            LEFT JOIN bots b ON b.id = k.tell_bot_id
      WHERE k.organization_id = $1
        AND LEAST(k.ended_at, k.expires_at) > NOW() - INTERVAL '${SHOWN_DAYS} days'
      ORDER BY LEAST(k.ended_at, k.expires_at) <= NOW(), LOWER(k.name), k.id`,
    [organizationId, ...seen.params]
  );
  return rows;
}

const record = (client, actor, organizationId, key, event) =>
  recordAuditEvent(client, {
    organizationId,
    severity: 'warn',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: key.id,
    targetType: 'connect_key',
    ...event
  });

/** Makes a key. The caller's own password was checked before; the second factor is spent here. */
async function create(organizationId, { name, can, days, wakeServiceId, botId }, actor, { proof, sight, ipAddress }) {
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const key = `nnk_${crypto.randomBytes(32).toString('base64url')}`;
  const { made, audit } = await EnrollmentService.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('connect-keys'), hashtext($1))", [organizationId]);
    // Held until the end: somebody blocked at this moment either ends this key too or keeps it from being made.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    await client.query('SELECT 1 FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR SHARE', [
      actor.id,
      organizationId
    ]);
    const { rows } = await client.query('SELECT runs_organisation($1, $2) AS runs', [actor.id, organizationId]);
    if (!rows[0].runs) throw refuse(403, 'administrators_only', 'Only an owner or administrator can do this');
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');

    if (wakeServiceId) {
      const seen = nodeVisibility(sight, {}, 2);
      const { rowCount } = await client.query(
        `SELECT 1 FROM services s JOIN nodes n ON n.id = s.node_id ${seen.join}
          WHERE s.id = $1 AND s.organization_id = $2 AND s.lan_host IS NOT NULL AND s.wake AND ${seen.where}`,
        [wakeServiceId, organizationId, ...seen.params]
      );
      if (rowCount === 0) throw refuse(400, 'cannot_be_woken', 'this is nothing that can be woken');
    }
    if (botId) {
      // Held until the end: who removes the bot meanwhile ends this key too.
      const { rowCount } = await client.query(
        "SELECT 1 FROM bots WHERE id = $1 AND organization_id = $2 AND kind = 'programs' FOR SHARE",
        [botId, organizationId]
      );
      if (rowCount === 0) throw refuse(400, 'no_such_bot', 'there is no such bot');
    }
    const inUse = await client.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE LOWER(k.name) = LOWER($2))::int AS named
         FROM connect_keys k WHERE k.organization_id = $1 AND ${WORKS}`,
      [organizationId, name]
    );
    if (inUse.rows[0].named > 0) throw refuse(409, 'name_in_use', 'another key already has this name');
    if (inUse.rows[0].n >= MAX_KEYS) throw refuse(409, 'too_many_keys', `at most ${MAX_KEYS} keys at a time`);
    // What nobody is shown any more.
    await client.query(
      `DELETE FROM connect_keys WHERE organization_id = $1
          AND LEAST(ended_at, expires_at) <= NOW() - INTERVAL '${SHOWN_DAYS} days'`,
      [organizationId]
    );
    const inserted = await client.query(
      `INSERT INTO connect_keys (id, organization_id, name, key_hash, can, wake_service_id, created_by, expires_at, tell_bot_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(days => $8), $9) RETURNING id, name, can, expires_at`,
      [
        `cnk-${crypto.randomUUID()}`,
        organizationId,
        name,
        hashOf(key),
        CAN.filter((c) => can.includes(c)),
        wakeServiceId ?? null,
        actor.id,
        days,
        botId ?? null
      ]
    );
    const row = inserted.rows[0];
    return {
      made: row,
      audit: await record(client, actor, organizationId, row, {
        eventType: 'CONNECT_KEY_CREATED',
        message: `Key ${row.name} for another program made by ${actor.username}: ${row.can.join(', ')}`,
        metadata: { can: row.can, expires_at: row.expires_at },
        ipAddress
      })
    };
  }).catch(async (err) => {
    // Written after the rollback. Somebody at an open session may be trying codes.
    if (err.code === 'second_factor_invalid') {
      await logAuditEvent({
        eventType: 'CONNECT_KEY_REJECTED',
        organizationId,
        severity: 'warn',
        actorUserId: actor.id,
        actorUsername: actor.username,
        message: `Key for another program not made: wrong second factor of ${actor.username}`,
        ipAddress
      });
    }
    throw err;
  });
  forwardAuditEvent(audit);
  return { ...made, key };
}

async function end(organizationId, id, actor, { ipAddress } = {}) {
  const { ended, audit } = await EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE connect_keys k SET ended_at = NOW(), ended_why = 'person'
        WHERE k.id = $1 AND k.organization_id = $2 AND ${WORKS} RETURNING k.id, k.name`,
      [id, organizationId]
    );
    if (!rows[0]) throw refuse(404, 'no_such_key', 'no such key');
    return {
      ended: rows[0],
      audit: await record(client, actor, organizationId, rows[0], {
        eventType: 'CONNECT_KEY_ENDED',
        message: `Key ${rows[0].name} for another program ended by ${actor.username}`,
        ipAddress
      })
    };
  });
  forwardAuditEvent(audit);
  return ended;
}

/**
 * The names of the keys that ended in this transaction because their maker left or lost the role: who does that has to know
 * which programs stop, those that manage the network among them (ADR 0108). The triggers of migrations 133 and 172 write the time of the transaction.
 */
async function endedNow(client, organizationId, userId) {
  const { rows } = await client.query(
    `SELECT name FROM (SELECT name, organization_id, created_by, ended_why, ended_at FROM connect_keys
                       UNION ALL SELECT name, organization_id, created_by, ended_why, ended_at FROM manage_keys) k
      WHERE organization_id = $1 AND created_by = $2 AND ended_why = 'maker' AND ended_at = NOW() ORDER BY LOWER(name)`,
    [organizationId, userId]
  );
  return rows.map((r) => r.name);
}

module.exports = { WORKS, CAN, DEFAULT_DAYS, MAX_DAYS, MAX_KEYS, find, list, create, end, endedNow };
