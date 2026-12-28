const { getPgPool } = require('../db/index');
const DuressService = require('../services/DuressService');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { countsFor } = require('../services/PersonalSwitch');
const { matches } = require('../utils/passwordMatch');
const { ownPasswordLimiter } = require('./rateLimit');

/** Something that must not be done with a session alone was tried with a wrong secret. */
function auditRejection(req, eventType, message, severity = 'critical') {
  return logAuditEvent({
    eventType,
    // About the platform, no single tenant.
    organizationId: null,
    severity,
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    message,
    ipAddress: req.ip
  });
}

/**
 * Whether the password is one that this account signs in with, for the ordinary console: its own, or the duress password
 * that ends the hidden groups. That one does here what it does at the sign-in, and the request goes on in the same way.
 * req.confirmedByDuress is for a route that changes these passwords. The opening password, and the one that ends the
 * account, are wrong ones here. req.confirmationCounts says whether it was the person, as the dead man's switch sees it
 * (services/PersonalSwitch.js): what is made with this request counts as much.
 */
async function confirms(req, password, user) {
  // Both, whatever the first says, as at the sign-in.
  const own = await matches(password, user?.password_hash);
  const duress = await matches(password, user?.password_hash_stealth_wipe);
  req.confirmationCounts = own && countsFor(user, 'password_hash');
  if (own || !duress) return own;
  if (!(await DuressService.isEnabledFor(user))) return false;
  try {
    await DuressService.wipeHiddenCompartments(user, { ipAddress: req.ip, via: 'confirm' });
  } catch (err) {
    logger.error(`Stealth wipe for ${user.id} failed: ${err.message}`);
  }
  req.confirmedByDuress = true;
  return true;
}

// An account of a company's sign-in has no password here. Where a route allows it, having signed in this recently counts.
const FRESH_SIGN_IN_MINUTES = 5;

/**
 * Asks for the caller's own password again: a session can be stolen, the password is not in it. After authentication.
 *
 * when(req) says whether this request needs it. A wrong one is answered with `status`, not to be taken for an expired
 * session where the console treats 401 that way, and goes into the audit trail. With freshSignIn, an account without a
 * password of its own passes for a few minutes after signing in.
 */
function requireOwnPassword({
  field,
  eventType,
  what,
  severity,
  status = 400,
  when = () => true,
  freshSignIn = false
}) {
  const check = async (req, res, next) => {
    try {
      const { rows } = await getPgPool().query(
        `SELECT id, username, role, organization_id, password_hash, password_hash_stealth_wipe, does_not_count
           FROM users WHERE id = $1`,
        [req.user.id]
      );
      if (freshSignIn && rows[0]?.password_hash === 'SSO_MANAGED_ACCOUNT') {
        const recent = await getPgPool().query(
          `SELECT 1 FROM console_sessions s
             LEFT JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
             LEFT JOIN organization_oidc_configs c ON c.id = p.config_id
            WHERE s.id = $1 AND s.user_id = $2 AND s.created_at > NOW() - $3 * INTERVAL '1 minute'
              -- The shared sign-in lets in whoever is signed in there without asking again, and says when it last asked.
              AND (c.strict IS NOT TRUE OR p.authenticated_at > NOW() - $3 * INTERVAL '1 minute')`,
          [req.sessionAuthority?.sessionId, req.user.id, FRESH_SIGN_IN_MINUTES]
        );
        if (recent.rowCount > 0) {
          // Such an account has no duress password.
          req.confirmationCounts = true;
          return next();
        }
        return res.status(status).json({
          error: `Sign out, sign in again and repeat this within ${FRESH_SIGN_IN_MINUTES} minutes`,
          code: 'sign_in_again'
        });
      }

      const password = req.body?.[field];
      if (!password || typeof password !== 'string') {
        return res
          .status(400)
          .json({ error: `Current password is required to confirm (${field})`, code: 'own_password_needed' });
      }
      if (await confirms(req, password, rows[0])) return next();

      await auditRejection(req, eventType, `${what}: password did not verify`, severity);
      return res.status(status).json({ error: 'Incorrect current password', code: 'own_password_wrong' });
    } catch (err) {
      return next(err);
    }
  };
  return async (req, res, next) => {
    let needed;
    try {
      needed = await when(req);
    } catch (err) {
      return next(err);
    }
    if (!needed) return next();
    return ownPasswordLimiter(req, res, (err) => (err ? next(err) : check(req, res, next)));
  };
}

module.exports = { requireOwnPassword, auditRejection };
