/**
 * Console sessions that began at an identity provider, and what the provider says of them since (ADR 0069).
 *
 * A refresh token of the provider works once, and using one twice ends the session it belongs to. So each session has its
 * own, one renewal of it runs at a time and the others wait for its result, also on other instances of this server; and
 * the new token is stored before anybody is answered.
 *
 * Whatever the provider answers, the account stays as it is: `invalid_grant` says that this session is over, not why.
 * When the provider cannot be asked, a session goes on until CONFIRMED_FOR_MS after its last good answer and then ends.
 * Access tokens end at that moment too, however they were made (ConsoleSessionService.persistPair).
 */

'use strict';

const crypto = require('node:crypto');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const Oidc = require('./OidcService');
const Protocol = require('./OidcProtocol');
const ProviderGroups = require('./ProviderGroups');

const CONFIRMED_FOR_MS = 15 * 60 * 1000;
/** Longer than the requests of one renewal can take together. After it, whoever renewed is taken for dead. */
const RENEWAL_SECONDS = 30;
const WAIT_MS = 150;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const over = (reason, code) => ({ active: false, reason, code });
const YES = { active: true };

// Renewals this instance is making. The database is asked too, for those of the others.
const running = new Map();

const read = async (sessionId, userId) =>
  (
    await getPgPool().query(
      `SELECT u.id AS user_id, u.username, u.status, u.role, u.password_hash, u.oidc_sub, u.oidc_idp_id, u.provider_refused_at,
              p.id, p.config_id, p.sub, p.nonce, p.refresh_token, p.ended_at,
              p.confirmed_at > NOW() - $3 * INTERVAL '1 millisecond' AS confirmed,
              c.organization_id, c.enabled, c.strict, c.linked_use_password,
              EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.role = 'owner'
                          AND m.organization_id = c.organization_id) AS owns
         FROM users u
         LEFT JOIN console_sessions s ON s.id = $1 AND s.user_id = u.id
         LEFT JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
         LEFT JOIN organization_oidc_configs c ON c.id = COALESCE(p.config_id, u.oidc_idp_id)
        WHERE u.id = $2`,
      [sessionId, userId, CONFIRMED_FOR_MS]
    )
  ).rows[0];

/**
 * Why an account that is connected to the shared sign-in may not use the password it has here, or null: the owner does not
 * let such accounts, or the shared sign-in said that this one has no access. That no outlasts the shared sign-in being
 * turned off; an administrator who wants the person in disconnects them. The way in of an owner and of an administrator of
 * the platform always stays open.
 */
function mustUseProvider(row) {
  if (!row.oidc_sub || !row.strict || row.owns || row.role === 'super-admin') return null;
  if (!row.enabled) return row.provider_refused_at === null ? null : 'blocked_there';
  return row.linked_use_password && row.provider_refused_at === null ? null : 'use_shared_sign_in';
}

/** Why a right password is not enough for this account, new or in a session it opened before; or null. */
async function passwordIsClosed(client, userId) {
  const { rows } = await client.query(
    `SELECT u.oidc_sub, u.role, u.provider_refused_at, c.strict, c.enabled, c.linked_use_password,
            EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.role = 'owner'
                        AND m.organization_id = c.organization_id) AS owns
       FROM users u JOIN organization_oidc_configs c ON c.id = u.oidc_idp_id WHERE u.id = $1`,
    [userId]
  );
  return rows.length > 0 ? mustUseProvider(rows[0]) : null;
}

/** Whether this session began at the provider of the account and has a yes from there of the last minute. */
async function justConfirmed(client, sessionId, user) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM console_sessions s JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
      WHERE s.id = $1 AND s.user_id = $2 AND p.config_id = $3 AND s.revoked_at IS NULL AND p.ended_at IS NULL
        AND p.confirmed_at > NOW() - INTERVAL '1 minute'`,
    [sessionId, user.id, user.oidc_idp_id]
  );
  return rowCount > 0;
}

/** Whether the session may go on. Called whenever it is renewed; the provider is asked every time. */
async function confirm(sessionId, userId) {
  const row = await read(sessionId, userId);
  if (!row) return over('User not found');
  if (row.status !== 'active') return over('Account inactive or suspended');
  if (!row.id) {
    if (row.password_hash === 'SSO_MANAGED_ACCOUNT' && row.oidc_sub) return over('Fresh sign-in required');
    const closed = mustUseProvider(row);
    if (closed) return over('Sign in with the shared sign-in', closed);
    return YES;
  }
  if (row.ended_at) return over('Session expired or revoked', 'provider_session_over');
  if (!row.enabled) {
    return end(row, 'Identity provider is no longer configured for this organization');
  }
  // Nothing to ask the provider with. Local status decides.
  if (!row.refresh_token) {
    await getPgPool().query('UPDATE provider_sign_ins SET confirmed_at = NOW() WHERE id = $1', [row.id]);
    return YES;
  }

  if (!running.has(row.id)) {
    running.set(
      row.id,
      renewOnce(row).finally(() => running.delete(row.id))
    );
  }
  return running.get(row.id);
}

async function renewOnce(row) {
  const me = crypto.randomUUID();
  let waited = false;
  for (;;) {
    const turn = await getPgPool().query(
      `UPDATE provider_sign_ins SET renewing_by = $2, renewing_until = NOW() + $3 * INTERVAL '1 second'
        WHERE id = $1 AND ended_at IS NULL AND (renewing_until IS NULL OR renewing_until < NOW())
          AND ($4::boolean IS FALSE OR renewing_by IS NOT NULL)
        RETURNING refresh_token, NOW() AS asked_at`,
      [row.id, me, RENEWAL_SECONDS, waited]
    );
    if (turn.rowCount > 0) return renew(row, me, turn.rows[0]);
    const now = (
      await getPgPool().query(
        `SELECT ended_at, renewing_by, confirmed_at > NOW() - $2 * INTERVAL '1 millisecond' AS confirmed
           FROM provider_sign_ins WHERE id = $1`,
        [row.id, CONFIRMED_FOR_MS]
      )
    ).rows[0];
    if (!now || now.ended_at) return over('Session expired or revoked');
    // Another instance was asking, and is done.
    if (waited && !now.renewing_by) return now.confirmed ? YES : over('Session expired or revoked');
    waited = true;
    await wait(WAIT_MS);
  }
}

async function renew(row, me, { refresh_token: sealed, asked_at: askedAt }) {
  try {
    const config = await Oidc.getConfigById(row.config_id);
    if (!config) return over('Identity provider is no longer configured for this organization');
    let answer;
    try {
      const provider = await Protocol.getProvider(config.issuer_url, { strict: config.strict });
      answer = await Protocol.clientRequest(provider, provider.doc.token_endpoint, config, {
        grant_type: 'refresh_token',
        refresh_token: await CryptoShreddingService.openForOrg(config.organization_id, sealed)
      });
    } catch (err) {
      return unanswered(row, err.message);
    }

    if (Protocol.refusedClient(answer)) {
      await Oidc.noteTrouble(config, 'client_refused');
      return unanswered(row, 'the client secret is refused', 'client_refused');
    }
    if (answer.body?.error === 'invalid_grant') {
      return end(row, 'The session at the identity provider is over', 'provider_session_over');
    }
    if (!answer.ok || !answer.body) return unanswered(row, `status ${answer.status}`);

    // The old token is spent, so the new one is stored before anything else can go wrong.
    const next = answer.body.refresh_token;
    if (typeof next === 'string' && next && !(await keep(row, me, config, next))) {
      Oidc.farewell(config, next);
      return over('Session expired or revoked');
    }
    return await judge(row, config, answer.body.id_token, askedAt);
  } finally {
    await getPgPool().query(
      'UPDATE provider_sign_ins SET renewing_by = NULL, renewing_until = NULL WHERE id = $1 AND renewing_by = $2',
      [row.id, me]
    );
  }
}

/** False when somebody signed out in the meantime. */
async function keep(row, me, config, refreshToken) {
  const sealed = await CryptoShreddingService.sealForOrg(config.organization_id, refreshToken);
  const { rowCount } = await getPgPool().query(
    'UPDATE provider_sign_ins SET refresh_token = $3 WHERE id = $1 AND renewing_by = $2 AND ended_at IS NULL',
    [row.id, me, sealed]
  );
  return rowCount === 1;
}

/** The provider said yes. Who it says this is, and with which groups, is checked as at the sign-in and holds at once. */
async function judge(row, config, idToken, askedAt) {
  try {
    let role = null;
    let checked = null;
    if (idToken || config.strict) {
      const claims = await Protocol.verifyIdToken(idToken || '', config, config.strict ? { nonce: row.nonce } : {});
      if (claims.nonce !== undefined && claims.nonce !== row.nonce) {
        throw new Oidc.OidcError('ID token rejected: nonce mismatch');
      }
      if (claims.sub !== row.sub) throw new Oidc.OidcError('ID token rejected: another subject');
      checked = claims;
      // An ordinary provider may leave the groups out of a renewal; then the role stays.
      if (config.strict || Array.isArray(claims.groups)) role = await Oidc.askRole(config, claims);
    }
    const work = async (client, mayGive) => {
      const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [row.user_id])).rows[0];
      if (!user || user.oidc_sub !== row.sub || user.oidc_idp_id !== config.id) {
        throw new Oidc.OidcError('This account is not connected any more');
      }
      if ((user.organization_id || 'org-default') !== config.organization_id) {
        throw new Oidc.OidcError('This account works in another organization now', 'removed');
      }
      const applied = role && (await Oidc.applyRole(client, user, config.organization_id, role, { mayGive }));
      await client.query('UPDATE provider_sign_ins SET confirmed_at = $2 WHERE id = $1 AND ended_at IS NULL', [
        row.id,
        askedAt
      ]);
      return {
        change: applied?.change,
        heard: checked ? await ProviderGroups.hear(client, config, user, checked) : []
      };
    };
    const { change, heard } = await Oidc.givingRole(config, row.sub, role, (mayGive) =>
      Oidc.inTransaction((client) => work(client, mayGive))
    );
    await Oidc.noteRoleChange(change);
    ProviderGroups.tell(config, heard);
    await Oidc.noteWorking(config);
    return YES;
  } catch (err) {
    if (Oidc.TROUBLES.includes(err.code)) {
      await Oidc.noteTrouble(config, err.code);
      return unanswered(row, err.message, err.code);
    }
    if (!(err instanceof Oidc.OidcError)) throw err;
    return end(row, err.message, err.code);
  }
}

/** Not a yes and not a no: the last yes counts for a while. */
function unanswered(row, why, code = 'provider_unreachable') {
  logger.warn(`The identity provider did not confirm the session of ${row.user_id}: ${why}`);
  return row.confirmed ? YES : end(row, `Identity provider gives no answer: ${why}`, code);
}

/** Ends this session, and nothing else. */
async function end(row, reason, code) {
  await Oidc.inTransaction(async (client) => {
    // The account before the session, as everywhere. Its trigger forgets the refresh token.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [row.user_id]);
    const { rows } = await client.query('SELECT id FROM console_sessions WHERE provider_sign_in_id = $1', [row.id]);
    for (const session of rows) {
      await require('./ConsoleSessionService').revokeFamily(client, row.user_id, session.id, 'identity_provider');
    }
  });
  logAuditEvent({
    eventType: 'AUTH_SSO_SESSION_ENDED',
    organizationId: row.organization_id,
    severity: 'info',
    targetId: row.user_id,
    targetType: 'user',
    message: `A session of ${row.username} that began at the identity provider ended: ${reason}`
  });
  return over(reason, code);
}

/**
 * Ties a sign-in at the provider to the session or to the second step it leads to. Returns when it started. The caller has
 * locked the account.
 */
async function claim(client, signInId, userId) {
  const { rows } = await client.query(
    `SELECT p.started_at, c.strict FROM provider_sign_ins p JOIN organization_oidc_configs c ON c.id = p.config_id
      WHERE p.id = $1 AND p.user_id = $2 AND p.ended_at IS NULL AND c.enabled FOR UPDATE OF p`,
    [signInId, userId]
  );
  return rows[0] || null;
}

/** What to tell the provider once a session has ended here: read before, sent after. Null when it did not begin there. */
async function openToken(sessionId) {
  const { rows } = await getPgPool().query(
    `SELECT p.config_id, p.refresh_token FROM console_sessions s JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
      WHERE s.id = $1 AND p.refresh_token IS NOT NULL`,
    [sessionId]
  );
  if (rows.length === 0) return null;
  const config = await Oidc.getConfigById(rows[0].config_id);
  return (
    config && {
      config,
      token: await CryptoShreddingService.openForOrg(config.organization_id, rows[0].refresh_token)
    }
  );
}

/** Runs what ends a session, and tells the provider. That it cannot be told never stands in the way. */
async function signOut(sessionId, work) {
  const open = await openToken(sessionId).catch((err) => {
    logger.warn(`The identity provider will not be told of a sign-out: ${err.message}`);
    return null;
  });
  const result = await work();
  if (open) Oidc.farewell(open.config, open.token);
  return result;
}

/** Sign-ins that led to no session, or to one that ran out, keep no refresh token. */
async function forgetFinished() {
  await getPgPool().query(
    `UPDATE provider_sign_ins p SET ended_at = NOW(), refresh_token = NULL
      WHERE p.ended_at IS NULL AND p.started_at < NOW() - INTERVAL '1 hour'
        AND NOT EXISTS (SELECT 1 FROM console_sessions s WHERE s.provider_sign_in_id = p.id AND s.expires_at > NOW())`
  );
}

module.exports = {
  CONFIRMED_FOR_MS,
  confirm,
  justConfirmed,
  mustUseProvider,
  passwordIsClosed,
  claim,
  signOut,
  forgetFinished
};
