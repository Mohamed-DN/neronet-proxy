const express = require('express');
const { passwordProblem } = require('../../utils/passwordRule');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { getPgPool } = require('../../db/index');
const { authenticateToken } = require('../../middleware/auth');
const { requireOwnPassword } = require('../../middleware/ownPassword');
const { logAuditEvent } = require('../../utils/audit');
const { retryDeadlock } = require('../../utils/retryDeadlock');
const EnrollmentService = require('../../services/EnrollmentService');
const { revokeUserSessionsWithClient } = require('../../services/ConsoleSessionService');

// Request field -> column, in the order sign-in tries them.
const TIERS = [
  ['pwd_standard', 'password_hash'],
  ['pwd_root', 'password_hash_root'],
  ['pwd_stealth', 'password_hash_stealth_wipe'],
  ['pwd_nuclear', 'password_hash_nuclear_wipe']
];

// Setup Steganographic Passwords
//
// These passwords can destroy data, so setting one needs the current password, the
// same as changing the ordinary one does (PUT /api/users/:id). A stolen session alone
// must not be enough to plant a wipe that the next sign-in would trigger.
const confirmHiddenPasswords = requireOwnPassword({
  field: 'current_password',
  eventType: 'AUTH_STEGANO_UPDATE_REJECTED',
  what: 'Passwords not changed'
});
router.post('/setup-passwords', authenticateToken, confirmHiddenPasswords, async (req, res, next) => {
  try {
    const body = req.body || {};
    const provided = TIERS.filter(([field]) => body[field]).map(([field, column]) => ({
      field,
      column,
      value: String(body[field])
    }));

    if (provided.length === 0) {
      return res.status(400).json({ error: 'No passwords provided to update' });
    }
    const problem = provided.map((p) => passwordProblem(p.value)).find(Boolean);
    if (problem) return res.status(400).json({ error: problem });

    const pool = getPgPool();
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = userRes.rows[0];

    // Sign-in stops at the first tier that matches, so a password shared by two tiers
    // silently disables the later one. Refuse that rather than store a duress
    // password that can never fire.
    const values = provided.map((p) => p.value);
    if (new Set(values).size !== values.length) {
      return res.status(400).json({ error: 'Each password must be different' });
    }
    const replaced = new Set(provided.map((p) => p.column));
    for (const [, column] of TIERS) {
      const storedHash = user[column];
      if (!storedHash || replaced.has(column)) continue;
      for (const p of provided) {
        if (await bcrypt.compare(p.value, storedHash)) {
          return res.status(400).json({ error: 'Each password must be different' });
        }
      }
    }

    const setClauses = [];
    const queryArgs = [];
    for (const p of provided) {
      queryArgs.push(await bcrypt.hash(p.value, 10));
      setClauses.push(`${p.column} = $${queryArgs.length}`);
    }
    // A password they had already is no choice of their own, if somebody else made it.
    const standard = provided.find((p) => p.column === 'password_hash');
    if (standard && !(await bcrypt.compare(standard.value, user.password_hash))) {
      setClauses.push('password_set_by_other_at = NULL');
    }
    queryArgs.push(req.user.id);
    await retryDeadlock(() =>
      EnrollmentService.transaction(async (client) => {
        await client.query(
          `UPDATE users SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $${queryArgs.length}`,
          queryArgs
        );
        await revokeUserSessionsWithClient(client, req.user.id, { keepSessionId: req.sessionAuthority.sessionId });
      })
    );

    logAuditEvent({
      eventType: 'AUTH_STEGANO_UPDATE',
      organizationId: req.user.organization_id,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.user.id,
      targetType: 'user',
      message: `User ${req.user.username} updated their multi-tier passwords`,
      ipAddress: req.ip
    });

    return res.status(200).json({ success: true, updated: provided.map((p) => p.column) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
