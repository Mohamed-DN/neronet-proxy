const crypto = require('crypto');
const express = require('express');
const RegistrationPolicy = require('../services/RegistrationPolicy');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const {
  loginLimiter,
  loginAddressLimiter,
  oidcStartLimiter,
  oidcFinishLimiter,
  registerLimiter,
  mfaAddressLimiter,
  mfaAccountLimiter,
  mfaChallengeLimiter,
  authenticatorSetupLimiter,
  authenticatorCodeLimiter
} = require('../middleware/rateLimit');
const router = express.Router();
const { getPgPool } = require('../db/index');
const { authenticateToken, verifyRefreshToken } = require('../middleware/auth');
const { blacklistToken, isTokenBlacklisted } = require('../db/valkey');
const { logAuditEvent } = require('../utils/audit');
const { setAuthCookies, clearAuthCookies, setOidcCookie, takeOidcCookie } = require('../utils/cookies');
const AlertService = require('../services/AlertService');
const OidcService = require('../services/OidcService');
const ProviderSessions = require('../services/ProviderSessions');
const DuressService = require('../services/DuressService');
const { revokeAccessTokenAndRefresh } = require('../services/AccessTokenRevocation');
const logger = require('../utils/logger');
const ConsoleSessionService = require('../services/ConsoleSessionService');
const MfaSessionService = require('../services/MfaSessionService');
const Browser = require('../services/BrowserContextService');
const { passwordProblem } = require('../utils/passwordRule');
const { SessionAuthorityError, authenticateConsoleRequest } = require('../services/SessionAuthority');
const { refuseOidc } = require('../utils/oidcAnswers');
const { setBrowserCookies, clearBrowserCookies, browserOperation } = require('../utils/browserCredentials');
const { requireOwnPassword, auditRejection } = require('../middleware/ownPassword');
const jwt = require('jsonwebtoken');
const AccountEmail = require('../services/AccountEmail');
const AccountName = require('../services/AccountName');
const EnrollmentService = require('../services/EnrollmentService');

// Pre-computed constant-time dummy bcrypt hash to prevent timing side-channel attacks on non-existent usernames
const DUMMY_BCRYPT_HASH = '$2a$10$wN3t8gX1ZkGkR0e2M8t0y.9gZ0n4p7s2e6u1v8w5x9y2z3a4b5c6d';

const SIGN_IN_TIERS = [
  ['password_hash', 'standard'],
  ['password_hash_root', 'root'],
  ['password_hash_stealth_wipe', 'stealth_wipe'],
  ['password_hash_nuclear_wipe', 'nuclear_wipe']
];

/**
 * The account a sign-in name refers to. The name is a username or an email address:
 * an exact username match always wins; only when there is none and the input holds an
 * "@" is it read as an email, case-insensitively. An email counts only when it is unique
 * (several accounts differing only in case match nobody) and is not a placeholder
 * nobody owns, so this can never sign someone in through an address they were not given.
 * Every non-match is the same null, which takes the same dummy-bcrypt path.
 */
async function findUserForSignIn(pool, identifier) {
  if (typeof identifier !== 'string') return null;
  const byName = await pool.query('SELECT * FROM users WHERE username = $1', [identifier]);
  if (byName.rows[0]) return byName.rows[0];
  if (!identifier.includes('@') || identifier.length > 255) return null;
  const byEmail = await pool.query('SELECT * FROM users WHERE lower(email) = lower($1) LIMIT 2', [identifier]);
  if (byEmail.rows.length !== 1) return null;
  if (AccountEmail.isReserved(byEmail.rows[0].email)) return null;
  return byEmail.rows[0];
}

// 1. Register User (Public)
router.post('/register', registerLimiter, async (req, res, next) => {
  try {
    if (!RegistrationPolicy.selfRegistrationAllowed()) {
      return res.status(403).json({
        error: 'registration_disabled',
        message: 'Accounts on this installation are created by an administrator.'
      });
    }
    // A role in the body is ignored. This endpoint is public; letting it choose the
    // role handed platform super-admin to anyone who asked.
    const { username, password, email } = req.body || {};
    const browser = browserOperation(req);

    if (!username || !password) {
      return res.status(400).json({ error: 'Missing required registration fields' });
    }
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });

    const userId = `usr-${uuidv4().substring(0, 8)}`;
    const userRole = 'user';
    const userEmail = email ? AccountEmail.read(email) : `${username}@sovereign.local`;
    AccountEmail.checkUsername(username, userEmail);
    const passwordHash = await bcrypt.hash(password, 10);

    const pool = getPgPool();
    if (await AccountName.isTaken(pool, username)) {
      return res.status(409).json({ error: 'Username already exists' });
    }
    // The account row is written outside the session transaction: refuse a stale
    // v2 intent before creating it, so a refused admission leaves no account.
    if (browser) await Browser.checkOperation(browser.proof, browser.operationId, ['register']);

    const registration = await EnrollmentService.transaction(async (client) => {
      if (email) await AccountEmail.take(client, userEmail);
      return client.query(
        `
      INSERT INTO users (
        id, username, email, password_hash, role, status, bypass_apps
      ) VALUES (
        $1, $2, $3, $4, $5, 'active', '[]'::jsonb
      ) RETURNING *
    `,
        [userId, username, userEmail, passwordHash, userRole]
      );
    });

    logAuditEvent({
      eventType: 'USER_REGISTER',
      // Public self-registration assigns no tenant: the created row's value (null).
      organizationId: registration.rows[0].organization_id ?? null,
      severity: 'info',
      actorUserId: userId,
      actorUsername: username,
      targetId: userId,
      targetType: 'user',
      message: `User ${username} registered successfully`,
      ipAddress: req.ip
    });

    const created = registration.rows[0];
    const session = await MfaSessionService.signIn({
      verifiedUser: created,
      passwordColumn: 'password_hash',
      accessTier: 'standard',
      ipAddress: req.ip,
      browser
    });
    if (session.mfa_required) return res.status(201).json(session);
    if (browser) {
      setBrowserCookies(req, res, session);
      return res.status(201).json({ candidate: session.browser, user: session.user });
    }
    setAuthCookies(req, res, session);

    return res.status(201).json({ token: session.token, user: session.user });
  } catch (err) {
    if (err instanceof AccountEmail.EmailError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// 2. Login User (Public - Strict bcrypt + constant-time dummy verification + MFA challenge)
router.post('/login', loginAddressLimiter, loginLimiter, async (req, res, next) => {
  try {
    const { username, password, totp_code, code } = req.body || {};
    const browser = browserOperation(req);

    if (!username || !password) {
      return res.status(400).json({ error: 'Missing username or password' });
    }

    const pool = getPgPool();
    const user = await findUserForSignIn(pool, username);

    // Timing side-channel mitigation: If user doesn't exist, perform dummy bcrypt comparison
    if (!user) {
      for (let i = 0; i < SIGN_IN_TIERS.length; i += 1) await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    let isMatch = false;
    let passwordColumn;
    let accessTier = 'standard'; // 'standard', 'root', 'stealth_wipe', 'nuclear_wipe'

    // All of them, whatever the first ones say: the time of the answer would otherwise tell whether an account has
    // hidden passwords, and which kind was typed. The first match wins.
    for (const [column, tier] of SIGN_IN_TIERS) {
      const same = await bcrypt.compare(password, user[column] || DUMMY_BCRYPT_HASH).catch(() => false);
      if (same && user[column] && !isMatch) {
        isMatch = true;
        passwordColumn = column;
        accessTier = tier;
      }
    }

    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // Before any duress action: a suspended account destroys nothing.
    if (user.status === 'suspended' || user.status === 'revoked') {
      return res.status(403).json({ error: 'Account is suspended or revoked' });
    }

    // Duress passwords. DuressService bounds what each may destroy to what this
    // account could delete through the API anyway; see the comment there.
    if (accessTier === 'stealth_wipe' || accessTier === 'nuclear_wipe') {
      if (!(await DuressService.isEnabledFor(user))) {
        // Where the organisation does not allow them, a duress password is a wrong one.
        return res.status(401).json({ error: 'Invalid username or password' });
      }
    }

    if (accessTier === 'stealth_wipe') {
      try {
        await DuressService.wipeHiddenCompartments(user, { ipAddress: req.ip, via: 'login' });
      } catch (err) {
        logger.error(`Stealth wipe for ${user.id} failed: ${err.message}`);
      }
      accessTier = 'standard'; // The decoy session opens either way.
    } else if (accessTier === 'nuclear_wipe') {
      try {
        await DuressService.wipeOwnAccount(user, { ipAddress: req.ip });
      } catch (err) {
        logger.error(`Nuclear wipe for ${user.id} failed: ${err.message}`);
      }
      // Looks like a failed sign-in, and never opens a session, whether or not the wipe completed.
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    // After the duress passwords, which have to work, and only for somebody who knew the password.
    if (await ProviderSessions.passwordIsClosed(getPgPool(), user.id)) {
      return res.status(403).json({ error: 'Sign in with the shared sign-in', code: 'use_shared_sign_in' });
    }

    const session = await MfaSessionService.signIn({
      verifiedUser: user,
      passwordColumn,
      accessTier,
      providedOtp: totp_code || code,
      ipAddress: req.ip,
      browser
    });
    if (session.mfa_required) return res.status(200).json(session);
    if (browser) setBrowserCookies(req, res, session);
    else setAuthCookies(req, res, session);

    logAuditEvent({
      eventType: 'AUTH_LOGIN',
      organizationId: session.user.organization_id,
      severity: 'info',
      actorUserId: session.user.id,
      actorUsername: session.user.username,
      targetId: session.user.id,
      targetType: 'user',
      message: `User ${session.user.username} logged in successfully`,
      ipAddress: req.ip
    });

    if (browser) return res.status(200).json({ candidate: session.browser, user: session.user });
    return res.status(200).json({ token: session.token, user: session.user });
  } catch (err) {
    next(err);
  }
});

/**
 * Who is calling an MFA endpoint: a full session, or the password step of a sign-in
 * (an "mfa_pending" token). The two are allowed different things; treating them the
 * same is what let the password step replace an enrolled authenticator.
 */
async function resolveMfaCaller(req) {
  if (Browser.browserProtocol(req)) {
    // v2: the password step presents its in-memory challenge token; a full session
    // is only the selected issuance. Never a legacy cookie or a Bearer header.
    const pending = req.body && req.body.mfa_token;
    if (pending) {
      if (jwt.decode(pending)?.type !== 'mfa_pending') throw new SessionAuthorityError(401, 'MFA challenge required');
      return MfaSessionService.resolveCaller(pending);
    }
    await authenticateConsoleRequest(req);
    return MfaSessionService.resolveCaller(req.token);
  }
  let token = (req.body && req.body.mfa_token) || '';
  const authHeader = req.headers['authorization'] || '';
  if (!token && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (!token && req.cookies && req.cookies.token) {
    token = req.cookies.token;
  }
  if (!token) {
    return { error: { status: 401, message: 'Authentication or MFA token required' } };
  }

  return MfaSessionService.resolveCaller(token);
}

// 2a. MFA Setup: start enrolling an authenticator.
//
// From the password step only for an account with no authenticator yet: that is how
// an account the policy requires MFA of enrols before its first session. Replacing an
// enrolled authenticator needs a full session, the password and a current code from it, or an
// unused recovery code for one that was lost; a first one from a full session needs the password.
// Either way
// the new secret is held as pending; the one in use is untouched until /mfa/verify
// confirms a code from the new one.
async function identifyMfaCaller(req, res, next) {
  // Whoever is nobody here counts as before a sign-in.
  const refuse = (err) => mfaAccountLimiter(req, res, (limited) => next(limited || err));
  try {
    const caller = await resolveMfaCaller(req);
    if (caller.error) return refuse(new SessionAuthorityError(caller.error.status, caller.error.message));
    req.mfaCaller = caller;
    if (!caller.passwordStepOnly) {
      req.user = req.user || caller.user;
      req.sessionAuthority = req.sessionAuthority || { sessionId: caller.decoded.sid };
    }
    return next();
  } catch (err) {
    return refuse(err);
  }
}

const fromSession = (req) => !req.mfaCaller.passwordStepOnly;
// Who is signed in counts for themselves. A house or an office is behind one address, and with it as the count the third
// person of a family who sets up an authenticator was sent away.
const limit =
  (inSession, ...atSignIn) =>
  (req, res, next) =>
    (fromSession(req) ? [inSession] : atSignIn).reduceRight(
      (then, limiter) => (err) => (err ? next(err) : limiter(req, res, then)),
      next
    )();
const confirmAuthenticator = requireOwnPassword({
  field: 'current_password',
  eventType: 'AUTH_MFA_SETUP_REJECTED',
  what: 'Authenticator not enrolled',
  freshSignIn: true,
  when: fromSession
});

const startEnrolment = [
  mfaAddressLimiter,
  identifyMfaCaller,
  limit(authenticatorSetupLimiter, mfaAccountLimiter),
  confirmAuthenticator
];
router.post('/mfa/setup', startEnrolment, async (req, res, next) => {
  try {
    const { setup, auditUser: user } = await MfaSessionService.setup(req.mfaCaller, req.body && req.body.current_code, {
      returnAuditContext: true,
      passwordConfirmed: fromSession(req),
      recoveryCode: req.body?.recovery_code
    });

    logAuditEvent({
      eventType: 'AUTH_MFA_SETUP_STARTED',
      organizationId: user.organization_id,
      severity: 'info',
      actorUserId: user.id,
      actorUsername: user.username,
      targetId: user.id,
      targetType: 'user',
      message: `User ${user.username} started enrolling an authenticator${user.totp_enabled ? ` to replace the current one, with a ${req.body?.recovery_code ? 'recovery code' : 'code of it'}` : ''}`,
      ipAddress: req.ip
    });

    return res.status(200).json(setup);
  } catch (err) {
    if (err.code === 'second_factor_invalid') {
      await auditRejection(req, 'AUTH_MFA_SETUP_REJECTED', 'Authenticator not replaced: the code did not verify');
    }
    next(err);
  }
});

// 2b. MFA Verify: completes a sign-in, or confirms an authenticator being enrolled.
//
// - Password step, account with an authenticator: a code (or a recovery code) from
//   the enrolled one completes the sign-in.
// - Password step, account without one: a code from the pending authenticator enrols
//   it and completes the sign-in.
// - Full session: a code from the pending authenticator replaces the enrolled one.
// The password-step token is spent when it completes a sign-in.
const limitCodes = limit(authenticatorCodeLimiter, mfaAccountLimiter, mfaChallengeLimiter);
router.post('/mfa/verify', mfaAddressLimiter, identifyMfaCaller, limitCodes, async (req, res, next) => {
  try {
    const caller = req.mfaCaller;
    const browser = browserOperation(req);
    const { session, confirmingPending } = await MfaSessionService.complete(
      caller,
      { ...req.body, ipAddress: req.ip },
      browser
    );
    if (browser) {
      setBrowserCookies(req, res, session);
      if (!caller.passwordStepOnly && req.browserIssuance) clearBrowserCookies(req, res, req.browserIssuance.id);
    } else setAuthCookies(req, res, session);
    const user = session.user;

    logAuditEvent({
      eventType: confirmingPending ? 'AUTH_MFA_ENROLLED' : 'AUTH_MFA_VERIFY',
      organizationId: user.organization_id,
      severity: 'info',
      actorUserId: user.id,
      actorUsername: user.username,
      targetId: user.id,
      targetType: 'user',
      message: confirmingPending
        ? `User ${user.username} enrolled an authenticator`
        : `User ${user.username} successfully verified MFA`,
      ipAddress: req.ip
    });

    if (browser)
      return res
        .status(200)
        .json(
          caller.passwordStepOnly
            ? { candidate: session.browser, user: session.user }
            : { selected: session.browser, user: session.user }
        );
    return res.status(200).json({ token: session.token, user: session.user });
  } catch (err) {
    next(err);
  }
});

// Browser-v2 refresh: only the selected issuance's refresh cookie, admitted by an
// operation whose expected predecessor is that issuance. A lost response is never
// repaired by replaying the consumed credential: the stale operation is refused at
// admission before any token row is touched. No cookie is written on refusal.
/** For how many seconds a token can be used: shorter while the identity provider does not answer. */
const lastsOf = (token) => Math.max(0, jwt.decode(token).exp - Math.floor(Date.now() / 1000));

async function refreshBrowser(req, res) {
  const credential = await Browser.selectedRefresh(req);
  const operationId = req.body && req.body.operation_id;
  if (await isTokenBlacklisted(credential.token)) return res.status(401).json({ error: 'Token has been revoked' });
  const decoded = verifyRefreshToken(credential.token);
  const userId = decoded && (decoded.sub || decoded.id);
  if (!decoded || !ConsoleSessionService.validSessionId(decoded.sid) || typeof userId !== 'string')
    return res.status(401).json({ error: 'Fresh sign-in required' });
  const idpStatus = await ProviderSessions.confirm(decoded.sid, userId);
  if (!idpStatus.active)
    return res.status(401).json({ error: idpStatus.reason, ...(idpStatus.code ? { code: idpStatus.code } : {}) });
  const session = await ConsoleSessionService.rotateSession({
    decoded,
    refreshToken: credential.token,
    ipAddress: req.ip,
    browser: {
      admit: async (client) => {
        const admitted = await Browser.admitOperation(client, credential.proof, operationId, ['refresh']);
        if (
          admitted.context.selected_issuance_id !== credential.issuanceId ||
          admitted.context.refresh_jti !== decoded.jti
        )
          throw new SessionAuthorityError(409, 'Browser selection changed');
        return admitted;
      },
      record: (client, admitted, rotated) => Browser.recordIssuance(client, admitted, rotated, { select: true })
    }
  });
  if (session.replay) {
    logAuditEvent({
      eventType: 'AUTH_REFRESH_REPLAY_DETECTED',
      organizationId: session.organizationId ?? null,
      severity: 'critical',
      actorUserId: session.userId,
      targetId: session.userId,
      targetType: 'user',
      message: 'Refresh replay detected; the affected session family was revoked.',
      ipAddress: req.ip
    });
    return res.status(401).json({ error: 'Revoked refresh token presented: entire session chain terminated' });
  }
  setBrowserCookies(req, res, session);
  clearBrowserCookies(req, res, credential.issuanceId);
  res.set('Cache-Control', 'no-store');
  return res.status(200).json({ selected: session.browser, user: session.user, lasts: lastsOf(session.token) });
}

// 3. Refresh Token (With atomic single-use rotation, replay detection, role re-read from PG, and HttpOnly cookies)
router.post('/refresh', async (req, res, next) => {
  try {
    if (Browser.browserProtocol(req)) return await refreshBrowser(req, res);
    const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
    let token = '';

    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    } else if (req.cookies && req.cookies.refreshToken) {
      token = req.cookies.refreshToken;
    } else if (req.body && (req.body.refreshToken || req.body.refresh_token)) {
      token = req.body.refreshToken || req.body.refresh_token;
    }

    if (!token) {
      return res.status(401).json({ error: 'Missing token for refresh' });
    }

    const blacklisted = await isTokenBlacklisted(token);
    if (blacklisted) {
      clearAuthCookies(req, res);
      return res.status(401).json({ error: 'Token has been revoked' });
    }

    const decoded = verifyRefreshToken(token);
    if (!decoded) {
      clearAuthCookies(req, res);
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }

    const userId = decoded.sub || decoded.id;
    if (!ConsoleSessionService.validSessionId(decoded.sid) || typeof userId !== 'string') {
      clearAuthCookies(req, res);
      return res.status(401).json({ error: 'Fresh sign-in required' });
    }
    // Network I/O must finish before acquiring the account/family SQL locks.
    const idpStatus = await ProviderSessions.confirm(decoded.sid, userId);
    if (!idpStatus.active) {
      clearAuthCookies(req, res);
      return res.status(401).json({ error: idpStatus.reason, ...(idpStatus.code ? { code: idpStatus.code } : {}) });
    }
    const session = await ConsoleSessionService.rotateSession({ decoded, refreshToken: token, ipAddress: req.ip });
    if (session.replay) {
      logAuditEvent({
        eventType: 'AUTH_REFRESH_REPLAY_DETECTED',
        organizationId: session.organizationId ?? null,
        severity: 'critical',
        actorUserId: session.userId,
        targetId: session.userId,
        targetType: 'user',
        message: 'Refresh replay detected; the affected session family was revoked.',
        ipAddress: req.ip
      });
      clearAuthCookies(req, res);
      return res.status(401).json({ error: 'Revoked refresh token presented: entire session chain terminated' });
    }
    setAuthCookies(req, res, session);
    return res.status(200).json({ token: session.token, user: session.user, lasts: lastsOf(session.token) });
  } catch (err) {
    next(err);
  }
});

// 4. Get Current User (Authenticated)
router.get('/me', authenticateToken, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const userRes = await pool.query(
      'SELECT id, username, email, role, status, organization_id, totp_enabled, bypass_apps, created_at, password_set_by_other_at, authenticator_reset_at, authenticator_reset_by FROM users WHERE id = $1',
      [req.user.id]
    );
    const user = userRes.rows[0] || null;

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let bypassApps = user.bypass_apps;
    if (typeof bypassApps === 'string') {
      try {
        bypassApps = JSON.parse(bypassApps);
      } catch (e) {
        bypassApps = [];
      }
    }

    // The membership role in the user's organisation, or null when there is none. The server
    // authorises with org_role || role (middleware/rbac.js), so the console reads the same value.
    const membershipRes = await pool.query(
      'SELECT role FROM memberships WHERE user_id = $1 AND organization_id = COALESCE($2, $3)',
      [user.id, user.organization_id, 'org-default']
    );
    const orgRole = membershipRes.rows[0]?.role || null;

    return res.status(200).json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        org_role: orgRole,
        // The settings page asks for this organisation and shows nothing without it.
        organization_id: user.organization_id || 'org-default',
        status: user.status,
        totp_enabled: Boolean(user.totp_enabled),
        bypass_apps: bypassApps || [],
        created_at: user.created_at,
        password_set_by_other_at: user.password_set_by_other_at,
        authenticator_reset_at: user.authenticator_reset_at,
        authenticator_reset_by: user.authenticator_reset_by
      }
    });
  } catch (err) {
    next(err);
  }
});

/** The browser somebody signs out in is told nothing more. It never stands in the way of signing out. */
async function endAlerts(req) {
  const browser = req.body && req.body.alert_browser;
  if (typeof browser !== 'string') return;
  await AlertService.removeBrowser(req.user.id, browser).catch((err) =>
    logger.warn('Alerts not ended for a browser that signed out', { error: err.message })
  );
}

// 5. Logout: commit durable access and refresh revocations before acknowledging.
router.post('/logout', authenticateToken, async (req, res, next) => {
  try {
    if (req.browserIssuance) {
      // The selected issuance is retired and its family revoked in one transaction,
      // ordered account -> context -> family. Only its own cookies are cleared.
      const issuance = req.browserIssuance;
      const signOut = async (client) => {
        await ConsoleSessionService.currentUser(client, req.user.id);
        const admitted = await Browser.admitOperation(client, req.browserProof, req.body && req.body.operation_id, [
          'logout'
        ]);
        if (admitted.context.selected_issuance_id !== issuance.id)
          throw new SessionAuthorityError(409, 'Browser selection changed');
        await ConsoleSessionService.lockFamily(client, req.user.id, req.sessionAuthority.sessionId);
        await client.query(
          `INSERT INTO access_token_revocations (token_hash, user_id, expires_at)
           VALUES ($1, $2, $3) ON CONFLICT (token_hash) DO NOTHING`,
          [
            crypto.createHash('sha256').update(req.token).digest('hex'),
            req.user.id,
            req.sessionAuthority.expiresAt ? new Date(req.sessionAuthority.expiresAt) : null
          ]
        );
        await ConsoleSessionService.revokeFamily(client, req.user.id, req.sessionAuthority.sessionId, 'logout');
        await Browser.recordLogout(client, admitted);
      };
      await ProviderSessions.signOut(req.sessionAuthority.sessionId, () => ConsoleSessionService.transaction(signOut));
      const remaining = req.sessionAuthority.expiresAt
        ? Math.max(1, Math.ceil((req.sessionAuthority.expiresAt - Date.now()) / 1000))
        : 900;
      await blacklistToken(req.token, remaining);
      await endAlerts(req);
      clearBrowserCookies(req, res, issuance.id);
      logAuditEvent({
        eventType: 'AUTH_LOGOUT',
        organizationId: req.user.organization_id,
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: req.user.id,
        targetType: 'user',
        message: `User ${req.user.username} logged out`,
        ipAddress: req.ip
      });
      return res.status(200).json({ success: true, message: 'Logged out successfully' });
    }

    const token = req.token;
    const refreshToken = (req.cookies && req.cookies.refreshToken) || (req.body && req.body.refreshToken);

    await ProviderSessions.signOut(req.sessionAuthority.sessionId, () =>
      revokeAccessTokenAndRefresh({
        token,
        userId: req.user.id,
        sessionId: req.sessionAuthority.sessionId,
        refreshToken,
        expiresAt: req.sessionAuthority.expiresAt
      })
    );
    // A cache entry may reject sooner; its absence can never grant access.
    const ttl = req.sessionAuthority.expiresAt
      ? Math.max(1, Math.ceil((req.sessionAuthority.expiresAt - Date.now()) / 1000))
      : 900;
    await blacklistToken(token, ttl);
    await endAlerts(req);

    clearAuthCookies(req, res);

    logAuditEvent({
      eventType: 'AUTH_LOGOUT',
      organizationId: req.user.organization_id,
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.user.id,
      targetType: 'user',
      message: `User ${req.user.username} logged out`,
      ipAddress: req.ip
    });

    return res.status(200).json({
      success: true,
      message: 'Logged out successfully'
    });
  } catch (err) {
    next(err);
  }
});

// WP-303: OIDC SSO Endpoints
router.get('/oidc/authorize', oidcStartLimiter, async (req, res, next) => {
  try {
    const { organization_id, redirect_uri } = req.query;
    if (!organization_id || !redirect_uri) {
      return res.status(400).json({ error: 'Missing organization_id or redirect_uri' });
    }
    const { pending, ...result } = await OidcService.generateAuthorizationUrl(organization_id, redirect_uri);
    setOidcCookie(req, res, pending, OidcService.STATE_TTL_MS);
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(result);
  } catch (err) {
    return refuseOidc(res, 400, err);
  }
});

router.post('/oidc/callback', oidcFinishLimiter, async (req, res, next) => {
  // Whatever happens next, this attempt cannot be finished a second time.
  const pending = takeOidcCookie(req, res);
  try {
    const browser = browserOperation(req);
    const { organization_id, code, state, redirect_uri } = req.body || {};
    // Which organisation it is stands in what this server sealed.
    if ((!browser && !organization_id) || !code || !state) {
      return res.status(400).json({ error: 'Missing required OIDC callback parameters' });
    }
    // Before the code is spent and an account made.
    if (browser) await Browser.checkOperation(browser.proof, browser.operationId, ['login']);

    const { user, mappedRole, signInId } = await OidcService.exchangeCodeAndAuthenticate(
      organization_id,
      code,
      state,
      redirect_uri,
      pending
    );
    const session = await MfaSessionService.signIn({
      verifiedUser: user,
      providerSignInId: signInId,
      accessTier: 'standard',
      ipAddress: req.ip,
      browser
    });
    ProviderSessions.forgetFinished().catch((err) =>
      logger.warn(`Finished sign-ins at an identity provider were not cleared: ${err.message}`)
    );
    res.set('Cache-Control', 'no-store');
    if (session.mfa_required) return res.status(200).json({ ...session, mappedRole });
    if (browser) setBrowserCookies(req, res, session);
    else setAuthCookies(req, res, session);

    logAuditEvent({
      eventType: 'AUTH_SSO_LOGIN_SUCCESS',
      organizationId: user.organization_id,
      severity: 'info',
      actorUserId: user.id,
      actorUsername: user.username,
      targetId: user.id,
      targetType: 'user',
      message: `User ${user.username} authenticated via OIDC SSO with mapped role ${mappedRole}`,
      ipAddress: req.ip
    });

    if (browser) return res.status(200).json({ candidate: session.browser, user: session.user, mappedRole });
    return res.status(200).json({ token: session.token, user: session.user, mappedRole });
  } catch (err) {
    return refuseOidc(res, 401, err);
  }
});

// Note: /setup-passwords is provided by the discrete deniability feature module (WP-107)
module.exports = router;
