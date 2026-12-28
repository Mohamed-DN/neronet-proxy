const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('../config/env');
const { getPgPool } = require('../db');
const Sessions = require('./ConsoleSessionService');
const { SessionAuthorityError, resolveAccessToken } = require('./SessionAuthority');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const TotpService = require('./TotpService');
const MfaPolicy = require('./MfaPolicy');
const Browser = require('./BrowserContextService');
const { SHARED, checkInPersonal, countsFor } = require('./PersonalSwitch');

// A sign-in with one of these, or at an identity provider, is the person being there and counts as a check-in of their
// dead man's switch (ADR 0101). The passwords that erase never do.
const CHECK_IN_PASSWORDS = ['password_hash', 'password_hash_root'];

const organization = (user) => user.organization_id || 'org-default';
const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');
const deny = (message = 'Fresh password verification required') => {
  throw new SessionAuthorityError(401, message);
};
const parseCodes = (value) => {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/**
 * A wrong second factor of somebody who is signed in. Not a 401: the console takes that for a session that ended.
 */
const wrongFactor = (message) => {
  throw new SessionAuthorityError(400, message, 'second_factor_invalid');
};

function verifyJwt(token) {
  try {
    return jwt.verify(token, config.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    deny('Invalid or expired token');
  }
}

async function lockedUser(client, id) {
  const result = await client.query('SELECT * FROM users WHERE id=$1 FOR UPDATE', [id]);
  const user = result.rows[0];
  if (!user || user.status !== 'active') deny('Active account required');
  return user;
}

function requireSnapshot(user, snapshot) {
  if (
    organization(user) !== organization(snapshot) ||
    String(user.console_auth_epoch) !== String(snapshot.console_auth_epoch)
  )
    deny();
}

async function challenge(client, token, decoded, user, lock = false) {
  if (decoded.type !== 'mfa_pending' || !Sessions.validSessionId(decoded.jti) || decoded.sub !== user.id) deny();
  const result = await client.query(
    `SELECT *, expires_at<=clock_timestamp() AS expired
    FROM console_mfa_challenges WHERE id=$1 AND user_id=$2 AND token_hash=$3 ${lock ? 'FOR UPDATE' : ''}`,
    [decoded.jti, user.id, digest(token)]
  );
  const row = result.rows[0];
  if (
    !row ||
    row.consumed_at ||
    row.expired ||
    row.issued_organization_id !== organization(user) ||
    String(row.issued_auth_epoch) !== String(user.console_auth_epoch)
  )
    deny();
  return row;
}

async function fullSession(client, token, decoded, user) {
  const family = await Sessions.lockFamily(client, user.id, decoded.sid);
  const revoked = await client.query(
    `SELECT token_hash FROM access_token_revocations WHERE token_hash=$1
    UNION ALL SELECT token_hash FROM refresh_tokens WHERE (token_hash=$1 OR token_hash=$2)
    AND (revoked=TRUE OR revoked_at IS NOT NULL) LIMIT 1`,
    [digest(token), token]
  );
  if (revoked.rowCount) deny('Token has been revoked');
  return family;
}

// Crypto may provision/rewrap an organization key. Finish it before acquiring the
// account lock; revalidate the sealed value and authentication epoch afterwards.
async function openSecret(user, value) {
  return CryptoShreddingService.openForOrg(user.organization_id, value);
}

// browser: optional { proof, operationId } of a browser-v2 login. Its context is locked
// after the account and before any family/token row, in this same transaction.
// providerSignInId: the first step was a sign-in at an identity provider instead of a password.
// What the provider asked for is not known here, so the second factor this server requires is
// still asked for.
async function signIn({
  verifiedUser,
  passwordColumn,
  providerSignInId = null,
  accessTier,
  providedOtp,
  ipAddress,
  browser = null
}) {
  const secret =
    verifiedUser.totp_enabled && providedOtp ? await openSecret(verifiedUser, verifiedUser.totp_secret) : null;
  return Sessions.transaction(async (client) => {
    const user = await lockedUser(client, verifiedUser.id);
    requireSnapshot(user, verifiedUser);
    if (providerSignInId) {
      if (!user.oidc_sub || user.oidc_sub !== verifiedUser.oidc_sub || user.oidc_idp_id !== verifiedUser.oidc_idp_id)
        deny();
    } else if (
      !passwordColumn ||
      !verifiedUser[passwordColumn] ||
      verifiedUser[passwordColumn] !== user[passwordColumn]
    )
      deny();
    const checksIn = providerSignInId
      ? countsFor(user, SHARED)
      : CHECK_IN_PASSWORDS.includes(passwordColumn) && countsFor(user, passwordColumn);
    const admitted = browser
      ? await Browser.admitOperation(client, browser.proof, browser.operationId, ['login', 'register'])
      : null;
    if (await MfaPolicy.isMfaRequired(user, client)) {
      if (user.totp_enabled && providedOtp) {
        if (user.totp_secret !== verifiedUser.totp_secret || !TotpService.verifyTotp(String(providedOtp), secret))
          deny('Invalid TOTP code');
        await spendLoginStep(client, user.id, secret, providedOtp);
      } else {
        const id = crypto.randomUUID();
        const token = jwt.sign({ sub: user.id, type: 'mfa_pending' }, config.JWT_SECRET, {
          expiresIn: '5m',
          jwtid: id
        });
        await client.query(
          `INSERT INTO console_mfa_challenges(id,user_id,token_hash,issued_organization_id,
          issued_auth_epoch,access_tier,expires_at,provider_sign_in_id,checks_in) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            id,
            user.id,
            digest(token),
            organization(user),
            user.console_auth_epoch,
            accessTier === 'root' ? 'root' : 'standard',
            new Date(jwt.decode(token).exp * 1000),
            providerSignInId,
            checksIn
          ]
        );
        return { mfa_required: true, mfa_setup_required: !user.totp_enabled, mfa_token: token };
      }
    }
    const session = await Sessions.issueSessionWithClient(client, {
      user: { ...user, compartment_access: accessTier },
      ipAddress,
      providerSignInId,
      checksIn
    });
    // In the same transaction: no session opens without it.
    await checkInPersonal(client, user.id, checksIn);
    if (admitted) session.browser = await Browser.recordIssuance(client, admitted, session, { select: false });
    return session;
  });
}

async function resolveCaller(token) {
  try {
    const decoded = verifyJwt(token);
    const passwordStepOnly = decoded.type === 'mfa_pending';
    if (!passwordStepOnly) await resolveAccessToken(token);
    const result = await getPgPool().query('SELECT * FROM users WHERE id=$1', [decoded.sub || decoded.id]);
    const user = result.rows[0];
    if (!user || user.status !== 'active') deny('Active account required');
    if (passwordStepOnly) await challenge(getPgPool(), token, decoded, user);
    return { token, decoded, user, passwordStepOnly };
  } catch (error) {
    if (error instanceof SessionAuthorityError) throw error;
    throw new SessionAuthorityError(503, 'MFA authority unavailable');
  }
}

async function callerLocked(client, caller, browser = null) {
  const decoded = verifyJwt(caller.token); // Recheck expiry after waiting for a SQL lock.
  const user = await lockedUser(client, caller.user.id);
  verifyJwt(caller.token);
  const now = new Date((await client.query('SELECT clock_timestamp() AS now')).rows[0].now).getTime();
  if (decoded.exp && decoded.exp * 1000 <= now) deny('Invalid or expired token');
  requireSnapshot(user, caller.user);
  // Lock order: account -> browser context -> MFA proof -> family -> token.
  const admitted = browser
    ? await Browser.admitOperation(
        client,
        browser.proof,
        browser.operationId,
        caller.passwordStepOnly ? ['login', 'register'] : ['mfa']
      )
    : null;
  const proof = caller.passwordStepOnly
    ? await challenge(client, caller.token, decoded, user, true)
    : await fullSession(client, caller.token, decoded, user);
  return { user, proof, decoded, now, admitted };
}

async function setup(
  caller,
  currentCode,
  { returnAuditContext = false, passwordConfirmed = false, recoveryCode = null } = {}
) {
  const priorSecret = caller.user.totp_enabled ? await openSecret(caller.user, caller.user.totp_secret) : null;
  const secret = TotpService.generateSecret(20);
  const qr = await TotpService.generateQrCode(caller.user.username, secret);
  const recoveryCodes = TotpService.generateRecoveryCodes(8);
  const sealed = await CryptoShreddingService.sealForOrg(caller.user.organization_id, secret);
  const auditUser = await Sessions.transaction(async (client) => {
    const { user, proof, decoded, now } = await callerLocked(client, caller);
    if (user.totp_enabled) {
      if (caller.passwordStepOnly)
        throw new SessionAuthorityError(
          409,
          'An authenticator is already enrolled. Sign in with it, then replace it from your account.'
        );
      if (!passwordConfirmed)
        throw new SessionAuthorityError(400, 'Current password is required to confirm (current_password)');
      if (recoveryCode) {
        // For an authenticator that was lost. The code is spent here, also when the new one is never confirmed.
        if (!(await spendRecoveryCode(client, user, String(recoveryCode)))) wrongFactor('Invalid recovery code');
      } else {
        if (
          user.totp_secret !== caller.user.totp_secret ||
          !currentCode ||
          !TotpService.verifyTotp(String(currentCode), priorSecret)
        )
          wrongFactor('A current code from the enrolled authenticator is required');
        await spendLoginStep(client, user.id, priorSecret, currentCode, wrongFactor);
      }
    } else if (!caller.passwordStepOnly && !passwordConfirmed) {
      // With a stolen session alone, a first authenticator would lock the owner out of their own account.
      throw new SessionAuthorityError(400, 'Current password is required to confirm (current_password)');
    }
    const proofId = caller.passwordStepOnly ? decoded.jti : decoded.sid;
    const proofType = caller.passwordStepOnly ? 'challenge' : 'session';
    const expiresAt = new Date(
      Math.min(decoded.exp ? decoded.exp * 1000 : Infinity, new Date(proof.expires_at).getTime(), now + 10 * 60 * 1000)
    );
    // Repeating setup from the same proof replaces its QR. A separate sign-in
    // cannot overwrite an enrollment that is still being confirmed.
    if (
      user.totp_pending_proof_id &&
      user.totp_pending_proof_id !== proofId &&
      new Date(user.totp_pending_expires_at).getTime() > now
    )
      throw new SessionAuthorityError(409, 'An authenticator setup is already pending in another sign-in');
    await client.query(
      `UPDATE users SET totp_pending_secret=$2,totp_pending_recovery_codes=$3::jsonb,
      totp_pending_proof_id=$4,totp_pending_proof_type=$5,totp_pending_expires_at=$6,totp_pending_auth_epoch=$7 WHERE id=$1`,
      [
        user.id,
        sealed,
        JSON.stringify(recoveryCodes.map((code) => TotpService.hashRecoveryCode(code))),
        proofId,
        proofType,
        expiresAt,
        user.console_auth_epoch
      ]
    );
    return {
      id: user.id,
      username: user.username,
      organization_id: user.organization_id,
      totp_enabled: user.totp_enabled
    };
  });
  const setup = { secret, ...qr, recoveryCodes };
  return returnAuditContext ? { setup, auditUser } : setup;
}

/** Whether this is an unused recovery code of the account, which the caller has locked. It is good once. */
async function spendRecoveryCode(client, user, recoveryCode) {
  const consumed = TotpService.verifyAndConsumeRecoveryCode(recoveryCode, parseCodes(user.totp_recovery_codes));
  if (!consumed.valid) return false;
  await client.query('UPDATE users SET totp_recovery_codes=$2::jsonb WHERE id=$1', [
    user.id,
    JSON.stringify(consumed.remainingCodes)
  ]);
  return true;
}

async function complete(caller, { code, recovery_code, ipAddress }, browser = null) {
  const confirmingPending = !(caller.passwordStepOnly && caller.user.totp_enabled);
  const sealed = confirmingPending ? caller.user.totp_pending_secret : caller.user.totp_secret;
  const secret = recovery_code && !confirmingPending ? null : await openSecret(caller.user, sealed);
  const replacing = confirmingPending && caller.user.totp_enabled;
  return Sessions.transaction(async (client) => {
    // Replacing one ends the signed-in apps, and with them devices: the lifecycle lock first, as every such writer.
    if (replacing) {
      await client.query('SELECT pg_advisory_xact_lock($1)', [require('./EnrollmentService').LIFECYCLE_LOCK_ID]);
    }
    const { user, proof, decoded, now, admitted } = await callerLocked(client, caller, browser);
    let sessionUser = user;
    if (confirmingPending) {
      if (!user.totp_pending_secret) throw new SessionAuthorityError(400, 'No authenticator is being enrolled');
      const proofId = caller.passwordStepOnly ? decoded.jti : decoded.sid;
      const type = caller.passwordStepOnly ? 'challenge' : 'session';
      if (
        user.totp_pending_proof_id !== proofId ||
        user.totp_pending_proof_type !== type ||
        String(user.totp_pending_auth_epoch) !== String(user.console_auth_epoch) ||
        !user.totp_pending_expires_at ||
        new Date(user.totp_pending_expires_at).getTime() <= now
      )
        deny('Authenticator setup expired or belongs to another sign-in');
      if (!code) throw new SessionAuthorityError(400, 'Missing code');
      if (sealed !== user.totp_pending_secret || !TotpService.verifyTotp(String(code), secret))
        (caller.passwordStepOnly ? deny : wrongFactor)('Invalid TOTP code');
      const updated = await client.query(
        `UPDATE users SET totp_secret=totp_pending_secret,
        totp_recovery_codes=COALESCE(totp_pending_recovery_codes,'[]'::jsonb),totp_enabled=TRUE,
        totp_pending_secret=NULL,totp_pending_recovery_codes=NULL,totp_pending_proof_id=NULL,
        totp_pending_proof_type=NULL,totp_pending_expires_at=NULL,totp_pending_auth_epoch=NULL,
        totp_last_used_step=$2 WHERE id=$1 RETURNING *`,
        // Counted for the new authenticator from here: this code is spent, the old one's codes no longer matter.
        [user.id, totpStepOf(secret, code)]
      );
      sessionUser = updated.rows[0];
      // Whoever still sits in another browser with the lost phone's session is out with the authenticator it had.
      if (replacing) {
        await Sessions.revokeUserSessionsWithClient(client, user.id, { keepSessionId: decoded.sid });
      }
    } else if (recovery_code) {
      if (!(await spendRecoveryCode(client, user, recovery_code))) deny('Invalid recovery code');
    } else if (code) {
      if (sealed !== user.totp_secret || !TotpService.verifyTotp(String(code), secret)) deny('Invalid TOTP code');
      await spendLoginStep(client, user.id, secret, code);
    } else throw new SessionAuthorityError(400, 'Missing code or recovery_code');

    let session;
    if (caller.passwordStepOnly) {
      const result = await client.query(
        'UPDATE console_mfa_challenges SET consumed_at=clock_timestamp() WHERE id=$1 AND consumed_at IS NULL',
        [proof.id]
      );
      if (result.rowCount !== 1) deny();
      session = await Sessions.issueSessionWithClient(client, {
        user: { ...sessionUser, compartment_access: proof.access_tier },
        ipAddress,
        providerSignInId: proof.provider_sign_in_id,
        checksIn: proof.checks_in
      });
      await checkInPersonal(client, user.id, proof.checks_in);
    } else {
      session = await Sessions.changeRootGrantWithClient(client, {
        userId: user.id,
        sessionId: decoded.sid,
        root: false,
        ipAddress
      });
    }
    // A sign-in yields a candidate; rotating the selected session selects atomically.
    if (admitted)
      session.browser = await Browser.recordIssuance(client, admitted, session, { select: !caller.passwordStepOnly });
    return { session, confirmingPending };
  });
}

// A fresh second-factor proof for a person who is already signed in, for one sensitive step
// (approving an app). It opens no session. It is judged in two parts so that it can be part of the
// caller's transaction: prepareFreshProof runs first and may touch the organisation's key (it must
// finish before the account lock is taken), applyFreshProof runs inside the transaction, with the
// account locked, and spends what the proof spends (a recovery code, or the time step of a code)
// there. If the transaction then fails for any other reason nothing was spent.
//
// Results: 'ok', 'required' (no code given), 'invalid' (wrong, or a code already used once), and
// 'setup' (the account must have a second factor and has none enrolled).
async function prepareFreshProof(userId) {
  const snapshot = (await getPgPool().query('SELECT * FROM users WHERE id=$1', [userId])).rows[0];
  if (!snapshot || snapshot.status !== 'active') return { state: 'invalid' };
  if (!(await MfaPolicy.isMfaRequired(snapshot))) return { state: 'ok' };
  if (!snapshot.totp_enabled) return { state: 'setup' };
  return { state: 'needed', sealed: snapshot.totp_secret, secret: await openSecret(snapshot, snapshot.totp_secret) };
}

const TOTP_STEP_MS = 30000;

/** The time step a code belongs to (the console accepts one step either side), or null. */
function totpStepOf(secret, code) {
  const counter = Math.floor(Date.now() / TOTP_STEP_MS);
  const clean = String(code).trim();
  for (let i = -1; i <= 1; i++) {
    if (TotpService.generateTotp(secret, { time: (counter + i) * TOTP_STEP_MS }) === clean) return counter + i;
  }
  return null;
}

/**
 * A code is good once: its step must be later than the last one accepted for this account. A last step that lies in the
 * future was stored while the clock of the server was ahead, and would keep the person out until then: it does not count.
 */
async function spendStep(client, userId, step) {
  const spent = await client.query(
    `UPDATE users SET totp_last_used_step=$2 WHERE id=$1
        AND (totp_last_used_step IS NULL OR totp_last_used_step < $2 OR totp_last_used_step > $3)`,
    [userId, step, Math.floor(Date.now() / TOTP_STEP_MS) + 1]
  );
  return spent.rowCount === 1;
}

/**
 * A code signs in once (RFC 6238, section 5.2), and cannot then approve an app either: somebody who saw it typed has
 * nothing. The account is locked, so of two sign-ins with one code the second waits and is refused.
 */
async function spendLoginStep(client, userId, secret, code, refuse = deny) {
  if (!(await spendStep(client, userId, totpStepOf(secret, code))))
    refuse('This code was already used. Wait for the next one');
}

async function applyFreshProof(client, userId, prepared, { code, recovery_code } = {}) {
  if (prepared.state === 'ok') return 'ok';
  if (prepared.state === 'setup') return 'setup';
  if (prepared.state !== 'needed') return 'invalid';
  const hasCode = typeof code === 'string' && code.length > 0;
  const hasRecovery = typeof recovery_code === 'string' && recovery_code.length > 0;
  if (!hasCode && !hasRecovery) return 'required';
  const user = await lockedUser(client, userId);
  // The factor must be the one the secret was opened for.
  if (!user.totp_enabled || user.totp_secret !== prepared.sealed) return 'invalid';
  if (hasRecovery) {
    return (await spendRecoveryCode(client, user, recovery_code)) ? 'ok' : 'invalid';
  }
  const matched = totpStepOf(prepared.secret, code);
  if (matched === null) return 'invalid';
  return (await spendStep(client, userId, matched)) ? 'ok' : 'invalid';
}

module.exports = { signIn, resolveCaller, setup, complete, prepareFreshProof, applyFreshProof };
