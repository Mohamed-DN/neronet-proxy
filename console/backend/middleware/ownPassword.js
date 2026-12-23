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

/**
 * Asks for the caller's own password again: a session can be stolen, the password is not in it. After authentication.
 *
 * when(req) says whether this request needs it. A wrong one is answered with `status`, not to be taken for an expired
 * session where the console treats 401 that way, and goes into the audit trail.
 */
function requireOwnPassword({ field, eventType, what, severity, status = 400, when = () => true }) {
  const check = async (req, res, next) => {
    try {
      const password = req.body?.[field];
      if (!password || typeof password !== 'string') {
        return res.status(400).json({ error: `Current password is required to confirm (${field})` });
      }
      const { rows } = await getPgPool().query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
      const hash = rows[0]?.password_hash;
      if (hash && (await bcrypt.compare(password, hash))) return next();

      await auditRejection(req, eventType, `${what}: password did not verify`, severity);
      return res.status(status).json({ error: 'Incorrect current password', code: 'own_password_wrong' });
    } catch (err) {
      return next(err);
    }
  };
  return (req, res, next) =>
    when(req) ? ownPasswordLimiter(req, res, (err) => (err ? next(err) : check(req, res, next))) : next();
}

module.exports = { requireOwnPassword, auditRejection };
