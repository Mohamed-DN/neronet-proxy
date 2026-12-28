const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { getPgPool } = require('../db');
const { signTokenUntil, signRefreshToken, signRefreshTokenUntil } = require('./ConsoleTokens');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { SessionAuthorityError } = require('./SessionAuthority');

// The shared sign-in ends its sessions after this long, however much they are used.
const PROVIDER_SESSION_MS = 24 * 60 * 60 * 1000;

const validSessionId = (id) =>
  typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

async function once(work) {
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Cutting a person off, above all, must not fail because somebody was editing one of their devices: a deadlock is run again. */
async function transaction(work) {
  try {
    return await retryDeadlock(() => once(work));
  } catch (error) {
    if (error instanceof SessionAuthorityError) throw error;
    throw new SessionAuthorityError(503, 'Session authority unavailable');
  }
}

async function currentUser(client, userId) {
  // Every transition locks the account before the family, including logout.
  const result = await client.query('SELECT * FROM users WHERE id=$1 FOR SHARE', [userId]);
  const user = result.rows[0];
  if (!user || user.status !== 'active') throw new SessionAuthorityError(401, 'Account inactive or suspended');
  return user;
}

async function lockFamily(client, userId, sessionId) {
  if (!validSessionId(sessionId)) throw new SessionAuthorityError(401, 'Fresh sign-in required');
  const result = await client.query(
    'SELECT *, expires_at<=clock_timestamp() AS expired FROM console_sessions WHERE id=$1 AND user_id=$2 FOR UPDATE',
    [sessionId, userId]
  );
  const family = result.rows[0];
  if (!family || family.revoked_at || family.expired)
    throw new SessionAuthorityError(401, 'Session expired or revoked');
  return family;
}

function principal(user, family, root) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    organization_id: user.organization_id || 'org-default',
    compartment_access: root ? 'root' : 'standard',
    sid: family.id,
    ...(root ? { root_grant_id: family.root_grant_id } : {})
  };
}

/**
 * Until when an access token of this session may last. One that began at an identity provider goes no further than the
 * provider's last yes allows, whatever the token is made for: unlocking the vault does not ask the provider. One that
 * began with a password gets none while the account has to come in through the provider.
 */
async function usableUntil(client, user, family) {
  const ProviderSessions = require('./ProviderSessions');
  if (!family.provider_sign_in_id) {
    if (await ProviderSessions.passwordIsClosed(client, user.id))
      throw new SessionAuthorityError(401, 'Sign in with the shared sign-in');
    return family.expires_at;
  }
  const { rows } = await client.query(
    `SELECT confirmed_at + $2 * INTERVAL '1 millisecond' AS until FROM provider_sign_ins
      WHERE id = $1 AND ended_at IS NULL`,
    [family.provider_sign_in_id, ProviderSessions.CONFIRMED_FOR_MS]
  );
  if (!rows.length || new Date(rows[0].until).getTime() <= Date.now())
    throw new SessionAuthorityError(401, 'Session expired');
  return new Date(Math.min(new Date(rows[0].until).getTime(), new Date(family.expires_at).getTime()));
}

async function persistPair(client, user, family, ipAddress, root = false) {
  const payload = principal(user, family, root);
  const remaining = Math.floor(new Date(family.expires_at).getTime() / 1000) - Math.floor(Date.now() / 1000);
  if (remaining <= 0) throw new SessionAuthorityError(401, 'Session expired');
  const token = signTokenUntil(payload, await usableUntil(client, user, family));
  // Refresh rotation cannot extend the absolute lifetime established at sign-in.
  const refreshToken = signRefreshTokenUntil(payload, family.expires_at);
  const expiry = new Date(jwt.decode(refreshToken).exp * 1000);
  await client.query(
    `INSERT INTO refresh_tokens(id,user_id,token_hash,expires_at,ip_address,revoked,revoked_at,session_id)
     VALUES($1,$2,$3,$4,(SELECT $5 FROM privacy_settings WHERE record_addresses),FALSE,NULL,$6)`,
    [
      `tok-${uuidv4()}`,
      user.id,
      crypto.createHash('sha256').update(refreshToken).digest('hex'),
      expiry,
      ipAddress || '127.0.0.1',
      family.id
    ]
  );
  if (root) {
    await client.query('UPDATE console_sessions SET root_grant_expires_at=$2 WHERE id=$1', [
      family.id,
      new Date(Math.min(jwt.decode(token).exp * 1000, new Date(family.expires_at).getTime()))
    ]);
  }
  const { sid, root_grant_id, ...visibleUser } = payload;
  // For the console to choose what to show, as GET /api/auth/me does. Not in the token: every
  // request reads the membership again.
  const membership = await client.query('SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2', [
    user.id,
    payload.organization_id
  ]);
  return {
    token,
    refreshToken,
    user: {
      ...visibleUser,
      org_role: membership.rows[0]?.role || null,
      totp_enabled: Boolean(user.totp_enabled),
      password_set_by_other_at: user.password_set_by_other_at,
      authenticator_reset_at: user.authenticator_reset_at,
      authenticator_reset_by: user.authenticator_reset_by
    }
  };
}

async function issueSession({ user: verifiedUser, ipAddress }) {
  return transaction((client) => issueSessionWithClient(client, { user: verifiedUser, ipAddress }));
}

// MFA consumption and session creation must commit on the same connection.
// The caller owns the transaction; this function never commits or acquires a pool client.
// providerSignInId: the sign-in at an identity provider this session begins with (ProviderSessions).
// checksIn: whether being in it counts for the person's dead man's switch (PersonalSwitch).
async function issueSessionWithClient(
  client,
  { user: verifiedUser, ipAddress, providerSignInId = null, checksIn = true }
) {
  const user = await currentUser(client, verifiedUser.id);
  const organization = user.organization_id || 'org-default';
  const root =
    verifiedUser.compartment_access === 'root' &&
    (verifiedUser.organization_id || 'org-default') === organization &&
    verifiedUser.password_hash_root === user.password_hash_root;
  const family = { id: uuidv4(), root_grant_id: root ? uuidv4() : null, provider_sign_in_id: providerSignInId };
  const initialRefresh = signRefreshToken(principal(user, family, root));
  family.expires_at = new Date(jwt.decode(initialRefresh).exp * 1000);
  if (providerSignInId) {
    const signIn = await require('./ProviderSessions').claim(client, providerSignInId, user.id);
    if (!signIn) throw new SessionAuthorityError(401, 'Fresh sign-in required');
    if (signIn.strict)
      family.expires_at = new Date(
        Math.min(family.expires_at.getTime(), new Date(signIn.started_at).getTime() + PROVIDER_SESSION_MS)
      );
  }
  await client.query(
    `INSERT INTO console_sessions(id,user_id,issued_organization_id,expires_at,root_grant_id,root_grant_expires_at,root_organization_id,
       provider_sign_in_id,checks_in) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      family.id,
      user.id,
      organization,
      family.expires_at,
      family.root_grant_id,
      root ? family.expires_at : null,
      root ? organization : null,
      providerSignInId,
      checksIn
    ]
  );
  return persistPair(client, user, family, ipAddress, root);
}

/** Before a person's own new password is written, in its transaction: their passkeys stay (migration 159). */
const keepPasskeys = (client, userId) =>
  client.query("SELECT set_config('neronet.own_password_of', $1, TRUE)", [userId]);

/** From here on this session is one that began at the provider, for no longer than those last. The account is locked. */
async function adoptProviderSignIn(client, userId, sessionId, signInId) {
  await lockFamily(client, userId, sessionId);
  await client.query(
    `UPDATE console_sessions SET provider_sign_in_id=$2,
       expires_at=LEAST(expires_at, NOW() + $3 * INTERVAL '1 millisecond') WHERE id=$1`,
    [sessionId, signInId, PROVIDER_SESSION_MS]
  );
}

async function revokeFamily(client, userId, sessionId, reason) {
  await client.query('UPDATE console_sessions SET revoked_at=NOW(), revocation_reason=$3 WHERE id=$1 AND user_id=$2', [
    sessionId,
    userId,
    reason
  ]);
  await client.query('UPDATE refresh_tokens SET revoked=TRUE,revoked_at=NOW() WHERE session_id=$1 AND user_id=$2', [
    sessionId,
    userId
  ]);
}

// browser: optional { admit(client), record(client, admitted, session) } of a browser-v2
// refresh, run after the account lock and before the family/token locks.
async function rotateSession({ decoded, refreshToken, ipAddress, browser = null }) {
  const userId = decoded.sub || decoded.id;
  if (!validSessionId(decoded.sid) || typeof userId !== 'string')
    throw new SessionAuthorityError(401, 'Fresh sign-in required');
  return transaction(async (client) => {
    const user = await currentUser(client, userId);
    const admitted = browser ? await browser.admit(client) : null;
    const family = await lockFamily(client, userId, decoded.sid);
    const hash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const result = await client.query(
      `SELECT *,expires_at<=clock_timestamp() AS expired FROM refresh_tokens
       WHERE user_id=$1 AND session_id=$2 AND token_hash=$3 FOR UPDATE`,
      [userId, family.id, hash]
    );
    const credential = result.rows[0];
    if (!credential) throw new SessionAuthorityError(401, 'Refresh token not recognized');
    if (credential.revoked || credential.revoked_at) {
      await revokeFamily(client, userId, family.id, 'refresh_replay');
      // Returning an error decision commits the revocation; throwing would roll it back.
      return { replay: true, userId, organizationId: family.issued_organization_id ?? null };
    }
    if (credential.expired) throw new SessionAuthorityError(401, 'Refresh token expired');
    const consumed = await client.query(
      'UPDATE refresh_tokens SET revoked=TRUE,revoked_at=NOW() WHERE id=$1 AND revoked=FALSE AND revoked_at IS NULL',
      [credential.id]
    );
    if (consumed.rowCount !== 1) throw new SessionAuthorityError(401, 'Refresh token already used');
    await client.query(
      'UPDATE console_sessions SET root_grant_id=NULL,root_grant_expires_at=NULL,root_organization_id=NULL WHERE id=$1',
      [family.id]
    );
    const session = await persistPair(client, user, family, ipAddress);
    if (admitted) session.browser = await browser.record(client, admitted, session);
    return session;
  });
}

async function changeRootGrant({
  userId,
  sessionId,
  root,
  verifiedRootHash,
  organizationIdAtIssue,
  ipAddress,
  browser = null
}) {
  return transaction((client) =>
    changeRootGrantWithClient(client, {
      userId,
      sessionId,
      root,
      verifiedRootHash,
      organizationIdAtIssue,
      ipAddress,
      browser
    })
  );
}

async function changeRootGrantWithClient(
  client,
  { userId, sessionId, root, verifiedRootHash, organizationIdAtIssue, ipAddress, browser = null }
) {
  const user = await currentUser(client, userId);
  // browser: optional rotation hooks of a v2 session, after the account lock.
  const admitted = browser ? await browser.admit(client) : null;
  const family = await lockFamily(client, userId, sessionId);
  if (
    root &&
    (!verifiedRootHash ||
      user.password_hash_root !== verifiedRootHash ||
      organizationIdAtIssue !== (user.organization_id || 'org-default'))
  ) {
    throw new SessionAuthorityError(401, 'Fresh vault password verification required');
  }
  family.root_grant_id = root ? uuidv4() : null;
  await client.query(
    'UPDATE console_sessions SET root_grant_id=$2,root_grant_expires_at=$3,root_organization_id=$4 WHERE id=$1',
    [
      family.id,
      family.root_grant_id,
      root ? family.expires_at : null,
      root ? user.organization_id || 'org-default' : null
    ]
  );
  await client.query('UPDATE refresh_tokens SET revoked=TRUE,revoked_at=NOW() WHERE session_id=$1 AND user_id=$2', [
    family.id,
    userId
  ]);
  const session = await persistPair(client, user, family, ipAddress, root);
  if (admitted) session.browser = await browser.record(client, admitted, session);
  return session;
}

async function revokeUserSessions(userId, { returnAuditContext = false } = {}) {
  const { revokedCount, organizationId } = await transaction(async (client) => {
    // The lifecycle lock first, as every writer that touches nodes and app sessions takes it.
    await client.query('SELECT pg_advisory_xact_lock($1)', [require('./EnrollmentService').LIFECYCLE_LOCK_ID]);
    return revokeUserSessionsWithClient(client, userId);
  });
  return returnAuditContext ? { revokedCount, organizationId } : revokedCount;
}

/**
 * The same inside the caller's transaction, which holds the lifecycle lock. `keepSessionId` is the session of the person
 * who asks, when they change their own password: they just proved who they are in it.
 */
async function revokeUserSessionsWithClient(client, userId, { keepSessionId = null } = {}) {
  // Exclusive account admission serializes the cut with creation of new families.
  const user = await client.query('SELECT id, organization_id FROM users WHERE id=$1 FOR UPDATE', [userId]);
  if (!user.rowCount) throw new SessionAuthorityError(404, 'User not found');
  await client.query(
    `UPDATE users SET console_auth_epoch=console_auth_epoch+1,
      totp_pending_secret=NULL,totp_pending_recovery_codes=NULL,
      totp_pending_proof_id=NULL,totp_pending_proof_type=NULL,
      totp_pending_expires_at=NULL,totp_pending_auth_epoch=NULL WHERE id=$1`,
    [userId]
  );
  await client.query('SELECT id FROM console_sessions WHERE user_id=$1 ORDER BY id FOR UPDATE', [userId]);
  await client.query(
    `UPDATE console_sessions SET revoked_at=COALESCE(revoked_at,NOW()),
       revocation_reason=COALESCE(revocation_reason,'account_revocation')
      WHERE user_id=$1 AND ($2::uuid IS NULL OR id<>$2::uuid)`,
    [userId, keepSessionId]
  );
  const result = await client.query(
    `UPDATE refresh_tokens SET revoked=TRUE,revoked_at=NOW()
      WHERE user_id=$1 AND (revoked=FALSE OR revoked IS NULL) AND ($2::uuid IS NULL OR session_id IS DISTINCT FROM $2::uuid)`,
    [userId, keepSessionId]
  );
  const revokedCount = result.rowCount || 0;
  // The apps this person approved lose their nodes with their sessions: an app that never asks for
  // anything must not keep its place in the network.
  await require('./AppAuthService').suspendUserApps(client, userId, 'sessions_revoked');
  return { revokedCount, organizationId: user.rows[0].organization_id };
}

module.exports = {
  keepPasskeys,
  PROVIDER_SESSION_MS,
  issueSession,
  issueSessionWithClient,
  adoptProviderSignIn,
  rotateSession,
  changeRootGrant,
  changeRootGrantWithClient,
  revokeUserSessions,
  revokeUserSessionsWithClient,
  transaction,
  currentUser,
  lockFamily,
  revokeFamily,
  validSessionId
};
