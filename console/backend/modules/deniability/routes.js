const express = require('express');
const { passwordProblem } = require('../../utils/passwordRule');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { getPgPool } = require('../../db/index');
const { authenticateToken } = require('../../middleware/auth');
const { requireOwnPassword } = require('../../middleware/ownPassword');
const { logAuditEvent } = require('../../utils/audit');
const { matches } = require('../../utils/passwordMatch');
const { retryDeadlock } = require('../../utils/retryDeadlock');
const { NONE, sightOf } = require('../../services/HiddenGroups');
const { mark } = require('../../services/PersonalSwitch');
const EnrollmentService = require('../../services/EnrollmentService');
const { keepPasskeys, revokeUserSessionsWithClient } = require('../../services/ConsoleSessionService');

// Request field -> column, in the order sign-in tries them.
const TIERS = [
  ['pwd_standard', 'password_hash'],
  ['pwd_root', 'password_hash_root'],
  ['pwd_stealth', 'password_hash_stealth_wipe'],
  ['pwd_nuclear', 'password_hash_nuclear_wipe']
];
const COLUMN = new Map(TIERS);
const OWN = 'password_hash';
const OPENING = 'password_hash_root';
const DURESS = 'password_hash_stealth_wipe';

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

    // An account always has its ordinary one.
    const remove = body.remove ?? [];
    if (!Array.isArray(remove) || remove.some((field) => !COLUMN.has(field) || COLUMN.get(field) === OWN)) {
      return res.status(400).json({ error: 'remove must name hidden passwords' });
    }
    if (provided.length === 0 && remove.length === 0) {
      return res.status(400).json({ error: 'No passwords provided to update' });
    }
    if (provided.some((p) => remove.includes(p.field))) {
      return res.status(400).json({ error: 'A password cannot be both set and removed' });
    }
    const problem = provided.map((p) => passwordProblem(p.value)).find(Boolean);
    if (problem) return res.status(400).json({ error: problem });

    const pool = getPgPool();
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
    const user = userRes.rows[0];

    // Sign-in stops at the first tier that matches, so a password shared by two tiers silently disables the later one.
    // Refused is only what the caller can know of: a clash within the request, or with the password they confirmed with.
    // Where it is the same as another one stored, that one makes room, and the answer does not say so.
    const values = provided.map((p) => p.value);
    if (new Set(values).size !== values.length) {
      return res.status(400).json({ error: 'Each password must be different' });
    }
    const standard = provided.find((p) => p.column === OWN);
    const set = new Set(provided.map((p) => p.column));
    const emptied = new Set(remove.map((field) => COLUMN.get(field)));
    const compared = TIERS.map(([, column]) => column).filter((column) => !set.has(column) && !emptied.has(column));
    let clash = !standard && values.includes(body.current_password);
    // How many are compared follows from the request alone, never from what is stored.
    for (const p of provided) {
      for (const column of compared) {
        if (!(await matches(p.value, user[column]))) continue;
        if (column === OWN) clash = true;
        else emptied.add(column);
      }
    }
    if (clash) return res.status(400).json({ error: 'Each password must be different' });

    const setClauses = [];
    const made = provided
      .filter((p) => [OWN, OPENING].includes(p.column))
      .map((p) => [p.column, req.confirmationCounts]);
    const queryArgs = [];
    for (const p of provided) {
      queryArgs.push(await bcrypt.hash(p.value, 10));
      setClauses.push(`${p.column} = $${queryArgs.length}`);
    }
    // A password they had already is no choice of their own, if somebody else made it.
    if (standard && !(await matches(standard.value, user[OWN])) && standard.value !== body.current_password) {
      setClauses.push('password_set_by_other_at = NULL');
    }
    // The password that confirmed this is for the caller the ordinary one: it ends when another takes its place, and
    // goes on working when only the hidden ones change.
    if (req.confirmedByDuress) {
      if (standard && !set.has(DURESS)) emptied.add(DURESS);
      if (!standard && (set.has(DURESS) || emptied.has(DURESS))) {
        setClauses.push(`${OWN} = ${DURESS}`);
        made.push([OWN, false]);
      }
    }
    for (const column of emptied) setClauses.push(`${column} = NULL`);
    queryArgs.push(req.user.id);

    const sight = sightOf(req.user);
    await retryDeadlock(() =>
      EnrollmentService.transaction(async (client) => {
        const { rows } = await client.query(
          'SELECT hidden_place, hidden_place_since::text AS since FROM users WHERE id = $1 FOR UPDATE',
          [req.user.id]
        );
        // Whichever password confirmed it: the passkeys must not tell the two apart.
        await keepPasskeys(client, req.user.id);
        await client.query(
          `UPDATE users SET ${setClauses.join(', ')}, updated_at = NOW() WHERE id = $${queryArgs.length}`,
          queryArgs
        );
        // Also with nothing in it: how much is done must not say which password confirmed this.
        await mark(client, req.user.id, made);
        await revokeUserSessionsWithClient(client, req.user.id, { keepSessionId: req.sessionAuthority.sessionId });
        // A new opening password is a new place that opens nothing (migration 158). Whoever has theirs open
        // takes it along, and opens it again with the new password: the change closed it (migration 039).
        if (set.has(OPENING) && sight !== NONE && rows[0].hidden_place === sight) {
          await client.query('UPDATE users SET hidden_place = $2, hidden_place_since = $3::timestamptz WHERE id = $1', [
            req.user.id,
            sight,
            rows[0].since
          ]);
        }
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

    return res.status(200).json({ success: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
