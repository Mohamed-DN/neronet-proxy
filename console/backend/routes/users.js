const express = require('express');
const { readPageParams, pageEnvelope } = require('../utils/pagination');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getPgPool } = require('../db/index');
const { authenticateToken, requireRole, requireSelfOrAdmin } = require('../middleware/auth');
const { matches } = require('../utils/passwordMatch');
const { sightOf, hiddenNode } = require('../services/HiddenGroups');
const { logAuditEvent, recordAuditEvent, forwardAuditEvent } = require('../utils/audit');
const { keepPasskeys, revokeUserSessions, revokeUserSessionsWithClient } = require('../services/ConsoleSessionService');
const AccountRemoval = require('../services/AccountRemoval');
const EnrollmentService = require('../services/EnrollmentService');
const AccountEmail = require('../services/AccountEmail');
const AccountName = require('../services/AccountName');
const { RemovalError } = require('../services/MemberRemoval');
const MemberStanding = require('../services/MemberStanding');
const RoleGroups = require('../services/RoleGroups');
const { mark } = require('../services/PersonalSwitch');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { passwordProblem } = require('../utils/passwordRule');
const { retryDeadlock } = require('../utils/retryDeadlock');

router.use(authenticateToken);

function formatUser(row) {
  if (!row) return null;
  let bypassApps = row.bypass_apps;
  if (typeof bypassApps === 'string') {
    try {
      bypassApps = JSON.parse(bypassApps);
    } catch (e) {
      bypassApps = [];
    }
  }
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    role: row.role,
    status: row.status,
    bypass_apps: bypassApps || [],
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

// 1. List Users (Super-Admin only)
router.get('/', requireRole('super-admin'), async (req, res, next) => {
  try {
    const { limit, offset } = readPageParams(req);

    const pool = getPgPool();
    const total = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    const result = await pool.query('SELECT * FROM users ORDER BY created_at ASC, id ASC LIMIT $1 OFFSET $2', [
      limit,
      offset
    ]);
    const rows = result.rows;

    const users = rows.map(formatUser);
    return res.status(200).json({ users, ...pageEnvelope({ items: users, total, limit, offset }) });
  } catch (err) {
    next(err);
  }
});

// 2. Create User (Super-Admin only)
// A stolen session must not make itself a second administrator, whose password it then knows.
const confirmNewAdministrator = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_CREATE_REJECTED',
  what: 'Administrator not created',
  when: (req) => req.body?.role === 'super-admin'
});
router.post('/', requireRole('super-admin'), confirmNewAdministrator, async (req, res, next) => {
  try {
    const { username, password, email, role, bypass_apps, organization_id } = req.body || {};

    if (!username || !password) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });

    const userId = `usr-${uuidv4().substring(0, 8)}`;
    const userRole = role === 'super-admin' ? 'super-admin' : 'user';
    const userEmail = email ? AccountEmail.read(email) : `${username}@sovereign.local`;
    AccountEmail.checkUsername(username, userEmail);
    const passwordHash = await bcrypt.hash(password, 10);
    const bypassAppsJson = JSON.stringify(Array.isArray(bypass_apps) ? bypass_apps : []);

    const pool = getPgPool();
    if (await AccountName.isTaken(pool, username)) {
      return res.status(409).json({ error: 'Username already exists' });
    }

    if (
      organization_id &&
      !(await pool.query('SELECT 1 FROM organizations WHERE id = $1 AND destroyed_at IS NULL', [organization_id]))
        .rowCount
    ) {
      return res.status(404).json({ error: 'Organization not found' });
    }

    // With an organisation the account is one of its people from the start: without the membership nobody would find it
    // among them, to give it a role, block it or remove it.
    const agreed = typeof req.body.agreed === 'string' ? req.body.agreed : undefined;
    const make = async (client) => {
      if (email) await AccountEmail.take(client, userEmail);
      await client.query(
        `INSERT INTO users (
           id, username, email, password_hash, role, status, bypass_apps, password_set_by_other_at, organization_id
         ) VALUES ($1, $2, $3, $4, $5, 'active', $6::jsonb, NOW(), $7)`,
        [userId, username, userEmail, passwordHash, userRole, bypassAppsJson, organization_id || null]
      );
      if (organization_id) {
        const member = { organizationId: organization_id, userId, asks: true, agreed, sight: sightOf(req.user) };
        await RoleGroups.changing(client, member, () =>
          client.query("INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, 'member')", [
            `mem-${uuidv4().substring(0, 8)}`,
            userId,
            organization_id
          ])
        );
      }
    };
    await RoleGroups.locked(() => EnrollmentService.transaction(make));

    const createdRes = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
    const createdUser = formatUser(createdRes.rows[0]);

    logAuditEvent({
      eventType: 'USER_CREATE',
      // Of the account made, null when it belongs to no organisation yet.
      organizationId: createdRes.rows[0]?.organization_id ?? null,
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: userId,
      targetType: 'user',
      message: `User ${username} created by ${req.user.username}`,
      ipAddress: req.ip
    });

    return res.status(201).json({ user: createdUser });
  } catch (err) {
    if (await RoleGroups.answer(err, sightOf(req.user), res)) return;
    if (err instanceof AccountEmail.EmailError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// 3. Get User By ID (Super-Admin or Self)
router.get('/:id', requireSelfOrAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const result = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    const row = result.rows[0] || null;

    if (!row) {
      return res.status(404).json({ error: 'User not found' });
    }
    return res.status(200).json({ user: formatUser(row) });
  } catch (err) {
    next(err);
  }
});

// 4. Update User (Super-Admin or Self)
// The password of the caller, whoever's is changed.
const confirmNewPassword = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_PASSWORD_CHANGE_REJECTED',
  what: 'Password not changed',
  severity: 'warn',
  when: (req) => Boolean(req.body?.password)
});
// People sign in with their address, and it says who they are. Asked once when the password changes too.
const confirmNewEmail = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_EMAIL_CHANGE_REJECTED',
  what: 'E-mail address not changed',
  severity: 'warn',
  freshSignIn: true,
  when: async (req) => {
    if (!req.body?.email || req.body.password || req.user.id !== req.params.id) return false;
    const { rows } = await getPgPool().query('SELECT email FROM users WHERE id = $1', [req.params.id]);
    return rows[0]?.email !== req.body.email;
  }
});
router.put('/:id', requireSelfOrAdmin, confirmNewPassword, confirmNewEmail, async (req, res, next) => {
  try {
    if (!req.body || Object.keys(req.body).length === 0) {
      return res.status(400).json({ error: 'Missing update body' });
    }

    const pool = getPgPool();
    const existingRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const updates = [];
    const params = [];
    let pIdx = 1;

    let newEmail = null;
    if (req.body.email && req.body.email !== existingRes.rows[0].email) {
      newEmail = AccountEmail.read(req.body.email);
      if (AccountEmail.isReserved(newEmail)) {
        return res.status(400).json({ error: 'This address is a placeholder', code: 'invalid_email' });
      }
      updates.push(`email = $${pIdx++}`);
      params.push(newEmail);
    }
    if (req.body.status && req.user.role === 'super-admin') {
      // Whoever was removed from their only organisation stays so, and without a place to work: only the block is lifted.
      if (req.body.status === 'active') {
        const waits = (then, otherwise) => `CASE WHEN ${AccountRemoval.REMOVED} THEN ${then} ELSE ${otherwise} END`;
        updates.push(
          `status = ${waits("'suspended'", `$${pIdx++}`)}`,
          `removed_from_organization_id = ${waits('u.removed_from_organization_id', 'NULL')}`,
          'suspended_before_removal = FALSE'
        );
      } else {
        updates.push(`status = $${pIdx++}`);
        // Whoever puts a removed person back does not lift this.
        updates.push('suspended_before_removal = (removed_from_organization_id IS NOT NULL)');
      }
      // By the platform, whoever blocked the account before.
      updates.push('blocked_in_organization_id = NULL', 'blocked_by_role = NULL');
      params.push(req.body.status);
    }
    if (req.body.bypass_apps !== undefined) {
      updates.push(`bypass_apps = $${pIdx++}::jsonb`);
      params.push(JSON.stringify(Array.isArray(req.body.bypass_apps) ? req.body.bypass_apps : []));
    }
    if (req.body.password) {
      const problem = passwordProblem(req.body.password);
      if (problem) return res.status(400).json({ error: problem });
      // The current one was checked before this. Whoever else knows it would know the new one.
      if (req.user.id === req.params.id && req.body.password === req.body.current_password) {
        return res.status(400).json({ error: 'The new password is the current one', code: 'password_unchanged' });
      }
      updates.push(`password_hash = $${pIdx++}`);
      params.push(await bcrypt.hash(req.body.password, 10));
      // Sign-in stops at the first one that matches: another password of this account that is the same would never count.
      const gone = new Set();
      for (const column of ['password_hash_root', 'password_hash_stealth_wipe', 'password_hash_nuclear_wipe']) {
        if (await matches(req.body.password, existingRes.rows[0][column])) gone.add(column);
      }
      // The one that confirmed this is the ordinary one for the caller, so it ends as well.
      if (req.user.id === req.params.id && req.confirmedByDuress) gone.add('password_hash_stealth_wipe');
      for (const column of gone) updates.push(`${column} = NULL`);
      // Whoever chose the password can act as this person: for a while they do not count as a second one.
      if (req.user.id !== req.params.id) updates.push('authority_since = NOW()', 'password_set_by_other_at = NOW()');
      else updates.push('password_set_by_other_at = NULL');
    }

    if (updates.length > 0) {
      const own = req.user.id === req.params.id;
      const suspends = req.user.role === 'super-admin' && req.body.status && req.body.status !== 'active';
      updates.push('updated_at = NOW()');
      params.push(req.params.id);
      const opens = req.user.role === 'super-admin' && req.body.status === 'active';
      const before = existingRes.rows[0];
      const orgId = before.organization_id || 'org-default';
      const agreed = typeof req.body.agreed === 'string' ? req.body.agreed : undefined;
      const change = () =>
        EnrollmentService.transaction(async (client, afterCommit) => {
          if (newEmail) await AccountEmail.take(client, newEmail, req.params.id);
          if (req.body.status === 'active') await AccountRemoval.requireOrganisation(client, req.params.id);
          if (suspends) await AccountRemoval.requireAnotherAdministrator(client, req.params.id);
          const written = [];
          if (own && req.body.password) await keepPasskeys(client, req.params.id);
          const write = () => client.query(`UPDATE users u SET ${updates.join(', ')} WHERE u.id = $${pIdx}`, params);
          if (opens) await MemberStanding.backAgain(client, req.params.id, { orgId, actor: req.user, agreed }, write);
          else if (suspends) await MemberStanding.goingOff(client, afterCommit, req.params.id, write);
          else await write();
          if (req.body.password) await mark(client, req.params.id, [['password_hash', !own || req.confirmationCounts]]);
          // Whoever stole a session must not outlive the new password, nor come back when a suspension is lifted. A
          // person who changes their own password keeps the session they did it in.
          if (suspends) {
            const taken = await MemberStanding.suspendWithClient(
              client,
              afterCommit,
              req.params.id,
              req.user,
              req.body.status
            );
            written.push(await MemberStanding.recordBlock(client, req.user, orgId, before, taken, req.ip));
          } else if (req.body.password) {
            await revokeUserSessionsWithClient(client, req.params.id, {
              keepSessionId: own ? req.sessionAuthority.sessionId : null
            });
          }
          if (opens && before.status !== 'active') {
            written.push(await MemberStanding.recordUnblock(client, req.user, orgId, before, req.ip));
          }
          if (req.body.password) {
            written.push(
              await recordAuditEvent(client, {
                eventType: 'USER_PASSWORD_CHANGE',
                organizationId: before.organization_id,
                severity: 'warn',
                actorUserId: req.user.id,
                actorUsername: req.user.username,
                targetId: req.params.id,
                targetType: 'user',
                message: `Password of ${before.username} changed by ${req.user.username}; other sessions ended`,
                ipAddress: req.ip
              })
            );
          }
          return written;
        });
      const records = await retryDeadlock(() => (opens ? RoleGroups.locked(change) : change()));
      for (const record of records) forwardAuditEvent(record);
    }

    const updatedRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    return res.status(200).json({ user: formatUser(updatedRes.rows[0]) });
  } catch (err) {
    if (await RoleGroups.answer(err, sightOf(req.user), res)) return;
    if (err instanceof RemovalError || err instanceof AccountEmail.EmailError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// 5. Delete User (Super-Admin only)
// With an administrator goes the switch of the platform they had set, so a stolen session is not enough for that.
const confirmAdministratorRemoval = requireOwnPassword({
  field: 'current_password',
  eventType: 'USER_DELETE_REJECTED',
  what: 'Administrator not deleted',
  freshSignIn: true,
  when: async (req) => {
    const { rows } = await getPgPool().query('SELECT role FROM users WHERE id = $1', [req.params.id]);
    return rows[0]?.role === 'super-admin';
  }
});
router.delete('/:id', requireRole('super-admin'), confirmAdministratorRemoval, async (req, res, next) => {
  try {
    const deleted = await AccountRemoval.deleteAccount(req.params.id, req.user, { ipAddress: req.ip });
    if (!deleted) {
      return res.status(404).json({ error: 'User not found' });
    }

    return res.status(200).json({ success: true, message: 'User deleted successfully' });
  } catch (err) {
    if (err instanceof RemovalError) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// 6. Get User Quota (Super-Admin or Self)
router.get('/:id/quota', requireSelfOrAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const user = userRes.rows[0];
    const countRes = await pool.query(
      `SELECT count(*) as count FROM nodes n WHERE n.user_id = $1 AND NOT ${hiddenNode('n', '$2')}`,
      [user.id, sightOf(req.user)]
    );
    const nodeCount = parseInt(countRes.rows[0].count, 10);

    // Usage, not entitlement. There are no tiers and no caps; how many nodes an
    // account has is still worth reporting, what it is allowed is not a thing.
    return res.status(200).json({
      user_id: user.id,
      used_nodes: nodeCount
    });
  } catch (err) {
    next(err);
  }
});

// 7. Revoke All User Sessions (Super-Admin or Self)
router.post('/:id/revoke-sessions', requireSelfOrAdmin, async (req, res, next) => {
  try {
    const { revokedCount, organizationId } = await revokeUserSessions(req.params.id, { returnAuditContext: true });
    logAuditEvent({
      eventType: 'USER_REVOKE_SESSIONS',
      organizationId,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'user',
      message: `All active sessions revoked for user ${req.params.id} by ${req.user.username}`,
      ipAddress: req.ip
    });
    return res.status(200).json({ ok: true, revoked_count: revokedCount });
  } catch (err) {
    next(err);
  }
});

// 8. Update Split Tunneling App Bypass (Super-Admin or Self)
router.put('/:id/split-tunneling', requireSelfOrAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const bypassApps = Array.isArray(req.body?.bypass_apps) ? req.body.bypass_apps : [];
    const result = await pool.query(
      'UPDATE users SET bypass_apps = $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING *',
      [JSON.stringify(bypassApps), req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    return res.status(200).json({ user: formatUser(result.rows[0]) });
  } catch (err) {
    next(err);
  }
});

// 9. Generate QR Onboarding Profile (Super-Admin or Self)
router.get('/:id/onboard-qr', requireSelfOrAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
    if (userRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    // There is no per-user WireGuard profile: a device enrols itself with a pre-auth
    // key and proves possession of its own key. This used to answer 200 with a
    // profile it made up (a fixed address, a public key and an endpoint that exist
    // nowhere) and an SVG placeholder labelled as a QR code.
    return res.status(501).json({
      error: 'not_implemented',
      message:
        'Per-user onboarding profiles are not available. Enrol a device with a pre-auth key from Nodes → Enroll Node.'
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
