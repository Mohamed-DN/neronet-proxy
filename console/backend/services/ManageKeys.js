/**
 * Keys with which a program manages the network (ADR 0108). The program makes its own pair and keeps the private half; an
 * administrator types its code in the console, compares four words and says what it may do. Nothing secret is handed over.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const Signature = require('./ManageSignature');
const { recordAuditEvent, forwardAuditEvent, logAuditEvent } = require('../utils/audit');

/** What a key can be made for, and whether it may prepare changes there. */
const AREAS = {
  services: ['read', 'write'],
  devices: ['read', 'write'],
  groups: ['read', 'write'],
  rules: ['read'],
  users: ['read'],
  alerts: ['read'],
  log: ['read']
};
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const MAX_KEYS = 10;
const UNUSED_DAYS = 90;
const SHOWN_DAYS = 30;
const ASK_MINUTES = 10;
const MAX_ASKS = 20;
const MAX_ASKS_FROM_ONE = 5;
/** 32 letters and digits that are not taken for each other: eight of them are 40 bits. */
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const hashOf = (code) => crypto.createHash('sha256').update(code).digest('hex');

/** When a key is over by itself. One without an end is over when nobody used it for long. */
const OVER_AT = `COALESCE(k.expires_at, GREATEST(k.last_used_on::timestamptz, k.created_at) + INTERVAL '${UNUSED_DAYS} days')`;
const WORKS = `k.ended_at IS NULL AND ${OVER_AT} > NOW()`;
/** One made by somebody who signs in at NeroID works for a week after NeroID last said yes to them. */
const VOUCHED = `(NOT k.by_provider OR EXISTS (SELECT 1 FROM provider_sign_ins p WHERE p.user_id = k.created_by
   AND p.confirmed_at BETWEEN NOW() - INTERVAL '7 days' AND NOW() + INTERVAL '2 minutes'))`;

/** The key with this fingerprint, if it works now. Its maker is looked at each time, beside the triggers of migration 172. */
async function find(fingerprint) {
  const { rows } = await getPgPool().query(
    `SELECT k.id, k.name, k.organization_id, k.can, k.public_key, k.fingerprint, k.created_by, k.expires_at,
            u.username AS made_by, k.last_used_on IS DISTINCT FROM CURRENT_DATE AS first_today
       FROM manage_keys k JOIN users u ON u.id = k.created_by
      WHERE k.fingerprint = $1 AND ${WORKS} AND ${VOUCHED} AND runs_organisation(k.created_by, k.organization_id)`,
    [fingerprint]
  );
  return rows[0] ?? null;
}

const used = (id) => getPgPool().query('UPDATE manage_keys SET last_used_on = CURRENT_DATE WHERE id = $1', [id]);

/** A program asks to be connected. It asked with its own signature, so nobody asks with the key of another one. */
async function ask({ publicKey, program, from }) {
  const fingerprint = Signature.fingerprintOf(publicKey);
  const code = Array.from({ length: 8 }, () => LETTERS[crypto.randomInt(LETTERS.length)]).join('');
  const endsAt = await EnrollmentService.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('manage-asks'))");
    const known = await client.query('SELECT 1 FROM manage_keys WHERE fingerprint = $1', [fingerprint]);
    if (known.rowCount > 0) throw refuse(409, 'key_known', 'this key was connected already: make a new one');
    await client.query('DELETE FROM manage_asks WHERE ends_at < NOW() OR fingerprint = $1', [fingerprint]);
    const { rows } = await client.query(
      'SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE asked_from = $1)::int AS own FROM manage_asks',
      [from]
    );
    if (rows[0].n >= MAX_ASKS || rows[0].own >= MAX_ASKS_FROM_ONE) {
      throw refuse(429, 'too_many_waiting', 'too many programs wait to be connected: try again in ten minutes');
    }
    const made = await client.query(
      `INSERT INTO manage_asks (fingerprint, public_key, program, asked_from, code_hash, ends_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(mins => $6)) RETURNING ends_at`,
      [fingerprint, publicKey, program, from, hashOf(code), ASK_MINUTES]
    );
    return made.rows[0].ends_at;
  });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, words: Signature.wordsOf(fingerprint), ends_at: endsAt };
}

/** People leave out the hyphen and write small letters. */
const codeOf = (typed) => {
  const code = typeof typed === 'string' ? typed.replace(/[\s-]/g, '').toUpperCase() : '';
  return code.length === 8 && [...code].every((c) => LETTERS.includes(c)) ? code : null;
};

async function askWith(code, client = getPgPool()) {
  const { rows } = await client.query('SELECT * FROM manage_asks WHERE code_hash = $1 AND ends_at > NOW()', [
    hashOf(codeOf(code) ?? '')
  ]);
  if (!rows[0]) throw refuse(404, 'no_such_code', 'this code is wrong or too old');
  return rows[0];
}

/** Who stands behind a code, before anything is made. */
async function look(code) {
  const { fingerprint, program, asked_from: from, ends_at } = await askWith(code);
  return { fingerprint, program, from, ends_at, words: Signature.wordsOf(fingerprint) };
}

async function list(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT k.id, k.name, k.can, k.created_at, k.expires_at, k.last_used_on::text, k.asked_from, u.username AS made_by,
            k.fingerprint, NOT ${VOUCHED} AS waits_for_sign_in, k.kept_at < NOW() - INTERVAL '1 year' AS still_needed,
            COALESCE(k.ended_at, CASE WHEN ${OVER_AT} <= NOW() THEN ${OVER_AT} END) AS ended_at,
            COALESCE(k.ended_why, CASE WHEN ${OVER_AT} <= NOW() THEN CASE WHEN k.expires_at IS NULL THEN 'unused' ELSE 'time' END END)
              AS ended_why
       FROM manage_keys k LEFT JOIN users u ON u.id = k.created_by
      WHERE k.organization_id = $1 AND LEAST(k.ended_at, ${OVER_AT}) > NOW() - INTERVAL '${SHOWN_DAYS} days'
      ORDER BY LEAST(k.ended_at, ${OVER_AT}) <= NOW(), LOWER(k.name), k.id`,
    [organizationId]
  );
  return rows.map(({ fingerprint, ...key }) => ({ ...key, words: Signature.wordsOf(fingerprint) }));
}

const record = (client, actor, organizationId, key, event) =>
  recordAuditEvent(client, {
    organizationId,
    severity: 'warn',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: key.id,
    targetType: 'manage_key',
    ...event
  });

/** Held until the end, as in ConnectKeys.create: somebody blocked at this moment ends this key, or keeps it from being made. */
async function requireRuns(client, actor, organizationId) {
  await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
  await client.query('SELECT 1 FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR SHARE', [
    actor.id,
    organizationId
  ]);
  const { rows } = await client.query('SELECT runs_organisation($1, $2) AS runs', [actor.id, organizationId]);
  if (!rows[0].runs) throw refuse(403, 'administrators_only', 'Only an owner or administrator can do this');
}

/** Connects the program behind a code. The caller's own password was checked before; the second factor is spent here. */
async function create(organizationId, { code, fingerprint, name, can, days }, actor, { proof, sessionId, ipAddress }) {
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  const { made, audit } = await EnrollmentService.transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('manage-asks'))");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('manage-keys'), hashtext($1))", [organizationId]);
    await requireRuns(client, actor, organizationId);
    const asked = await askWith(code, client);
    // What the page showed four words of is what is connected.
    if (asked.fingerprint !== fingerprint) throw refuse(409, 'another_program', 'this code is of another program now');
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
    const inUse = await client.query(
      `SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE LOWER(k.name) = LOWER($2))::int AS named
         FROM manage_keys k WHERE k.organization_id = $1 AND ${WORKS}`,
      [organizationId, name]
    );
    if (inUse.rows[0].named > 0) throw refuse(409, 'name_in_use', 'another key already has this name');
    if (inUse.rows[0].n >= MAX_KEYS) throw refuse(409, 'too_many_keys', `at most ${MAX_KEYS} keys at a time`);
    await client.query(
      `DELETE FROM manage_keys k WHERE k.organization_id = $1
          AND LEAST(k.ended_at, ${OVER_AT}) <= NOW() - INTERVAL '${SHOWN_DAYS} days'`,
      [organizationId]
    );
    const session = await client.query(
      `SELECT provider_sign_in_id IS NOT NULL AS by_provider FROM console_sessions WHERE id = $1 AND user_id = $2`,
      [sessionId ?? null, actor.id]
    );
    const { rows } = await client.query(
      `INSERT INTO manage_keys (id, organization_id, name, public_key, fingerprint, can, created_by, by_provider, expires_at, asked_from)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() + make_interval(days => $9), $10) RETURNING id, name, can, expires_at`,
      [
        `mgk-${crypto.randomUUID()}`,
        organizationId,
        name,
        asked.public_key,
        asked.fingerprint,
        JSON.stringify(can),
        actor.id,
        Boolean(session.rows[0]?.by_provider),
        days,
        asked.asked_from
      ]
    );
    await client.query('DELETE FROM manage_asks WHERE fingerprint = $1', [asked.fingerprint]);
    const areas = Object.entries(can).map(([area, how]) => `${area} ${how}`);
    return {
      made: rows[0],
      audit: await record(client, actor, organizationId, rows[0], {
        eventType: 'MANAGE_KEY_CREATED',
        message: `Management API key ${name} made by ${actor.username}: ${areas.join(', ')}`,
        metadata: { can, expires_at: rows[0].expires_at, asked_from: asked.asked_from },
        ipAddress
      })
    };
  }).catch(async (err) => {
    // Written after the rollback. Somebody at an open session may be trying codes.
    if (err.code === 'second_factor_invalid') {
      await logAuditEvent({
        eventType: 'MANAGE_KEY_REJECTED',
        organizationId,
        severity: 'warn',
        actorUserId: actor.id,
        actorUsername: actor.username,
        message: `Management API key not made: wrong second factor of ${actor.username}`,
        ipAddress
      });
    }
    throw err;
  });
  forwardAuditEvent(audit);
  return { ...made, words: Signature.wordsOf(fingerprint) };
}

/** Ends a key, and with it all that it prepared and nobody approved. In the caller's transaction; the record comes last. */
async function endIn(client, organizationId, id, actor, ipAddress) {
  const { rows } = await client.query(
    `UPDATE manage_keys k SET ended_at = NOW(), ended_why = 'person'
      WHERE k.id = $1 AND k.organization_id = $2 AND ${WORKS} RETURNING k.id, k.name`,
    [id, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_key', 'no such key');
  await client.query(
    "UPDATE manage_plans SET state = 'rejected', decided_at = NOW(), decided_by = $2 WHERE key_id = $1 AND state = 'waiting'",
    [id, actor.id]
  );
  const audit = await record(client, actor, organizationId, rows[0], {
    eventType: 'MANAGE_KEY_ENDED',
    message: `Management API key ${rows[0].name} ended by ${actor.username}`,
    ipAddress
  });
  return { ended: rows[0], audit };
}

async function end(organizationId, id, actor, { ipAddress } = {}) {
  const { ended, audit } = await EnrollmentService.transaction((client) =>
    endIn(client, organizationId, id, actor, ipAddress)
  );
  forwardAuditEvent(audit);
  return ended;
}

/** Once a year somebody says that a key is still needed. */
async function keep(organizationId, id) {
  const { rowCount } = await getPgPool().query(
    `UPDATE manage_keys k SET kept_at = NOW() WHERE k.id = $1 AND k.organization_id = $2 AND ${WORKS}`,
    [id, organizationId]
  );
  if (rowCount === 0) throw refuse(404, 'no_such_key', 'no such key');
}

module.exports = {
  AREAS,
  DEFAULT_DAYS,
  MAX_DAYS,
  OVER_AT,
  VOUCHED,
  WORKS,
  ask,
  create,
  end,
  endIn,
  find,
  keep,
  list,
  look,
  used
};
