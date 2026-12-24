const bcrypt = require('bcryptjs');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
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
      const { rows } = await getPgPool().query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
      const hash = rows[0]?.password_hash;
      if (freshSignIn && hash === 'SSO_MANAGED_ACCOUNT') {
        const recent = await getPgPool().query(
          `SELECT 1 FROM console_sessions s
             LEFT JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
             LEFT JOIN organization_oidc_configs c ON c.id = p.config_id
            WHERE s.id = $1 AND s.user_id = $2 AND s.created_at > NOW() - $3 * INTERVAL '1 minute'
              -- The shared sign-in lets in whoever is signed in there without asking again, and says when it last asked.
              AND (c.strict IS NOT TRUE OR p.authenticated_at > NOW() - $3 * INTERVAL '1 minute')`,
          [req.sessionAuthority?.sessionId, req.user.id, FRESH_SIGN_IN_MINUTES]
        );
        if (recent.rowCount > 0) return next();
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
      if (hash && (await bcrypt.compare(password, hash))) return next();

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
