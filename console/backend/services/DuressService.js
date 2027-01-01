/**
 * Duress passwords: what they may destroy.
 *
 * An account holder can register passwords that destroy data when used to sign in.
 * The holder picks those passwords, so whatever they destroy has to be bounded by
 * what the same holder could delete through the ordinary API:
 *
 *   - nuclear: the holder's own account and devices;
 *   - stealth: the hidden compartments of the holder's own organisation, and only
 *     for an organisation owner or admin, the roles allowed to delete a compartment.
 *
 * Nothing crosses an organisation boundary. Both are honoured only where the
 * organisation has the deniability module enabled; elsewhere a duress password is
 * treated as a wrong password.
 *
 * Keys are revoked before any row is deleted, as the node delete endpoint does. Once
 * the rows are gone the keys cannot be looked up, and peers would keep tunnels open
 * to devices that no longer exist. If revocation fails nothing is deleted.
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getPgPool } = require('../db/index');
const EnrollmentService = require('./EnrollmentService');
const RevocationEngine = require('./RevocationEngine');
const { isLastAdministrator } = require('./AccountRemoval');
const { revokeUserSessionsWithClient } = require('./ConsoleSessionService');
const { bumpNetmap } = require('./AclEngine');
const ModuleLoader = require('./ModuleLoader');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { compartmentOf } = require('./HiddenGroups');

const DEFAULT_ORG = 'org-default';

// The roles DELETE /api/compartments/:id accepts.
const COMPARTMENT_DELETE_ROLES = new Set(['owner', 'admin']);

function orgOf(user) {
  return user.organization_id || DEFAULT_ORG;
}

/** Whether the user's organisation allows duress passwords at all. */
async function isEnabledFor(user) {
  return ModuleLoader.isModuleEnabledForOrg(orgOf(user), 'deniability');
}

/** The user's role in their organisation, resolved the way middleware/rbac does. */
async function orgRoleOf(user) {
  const res = await getPgPool().query('SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2', [
    user.id,
    orgOf(user)
  ]);
  if (res.rows.length > 0) return res.rows[0].role;
  return user.role === 'super-admin' ? 'owner' : 'member';
}

/**
 * Locks an account for good, its timers included: whoever is locked out can no longer check in, and one that ran out
 * later would delete what the lock keeps.
 */
async function lockAccount(client, userId) {
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  await client.query(
    `UPDATE users
        SET status = 'revoked', password_hash = $1, password_hash_root = NULL,
            password_hash_stealth_wipe = NULL, password_hash_nuclear_wipe = NULL,
            scheduled_deletion_at = NULL, updated_at = NOW()
      WHERE id = $2`,
    [unusable, userId]
  );
  await client.query("DELETE FROM dead_man_switch WHERE user_id = $1 AND switch_tier = 'personal_user'", [userId]);
  await revokeUserSessionsWithClient(client, userId);
}

/**
 * Nuclear: destroy the holder's own account and every device it owns.
 *
 * The account is locked instead of deleted, with sessions ended and every password replaced, in two cases: the keys
 * could not be revoked (the rows stay so that they still can be), or it is the last administrator of the platform.
 * Without one the server would make its first account again at the next start, with the password in its configuration.
 */
async function wipeOwnAccount(user, { ipAddress } = {}) {
  let revokedKeys = null;
  let locked = true;
  try {
    ({ revokedKeys, locked } = await retryDeadlock(() =>
      EnrollmentService.transaction(async (client) => {
        await client.query('SELECT id FROM nodes WHERE user_id = $1 ORDER BY id FOR UPDATE', [user.id]);
        const last = user.role === 'super-admin' && (await isLastAdministrator(client, user.id));
        const keys = await RevocationEngine.revokeUserNodes(user.id, {
          reason: 'duress_wipe',
          actorId: user.id,
          client
        });
        await client.query('DELETE FROM nodes WHERE user_id = $1', [user.id]);
        if (last) await lockAccount(client, user.id);
        // Sessions, memberships and pre-auth keys go with the account (ON DELETE CASCADE).
        else await client.query('DELETE FROM users WHERE id = $1', [user.id]);
        return { revokedKeys: keys, locked: last };
      })
    ));
  } catch (err) {
    logger.error(`Duress wipe for ${user.id} failed, locking the account instead: ${err.message}`);
    await EnrollmentService.transaction((client) => lockAccount(client, user.id));
  }

  await bumpNetmap();

  logAuditEvent({
    eventType: locked ? 'DURESS_NUCLEAR_LOCK' : 'DURESS_NUCLEAR_WIPE',
    organizationId: orgOf(user),
    severity: 'critical',
    actorUserId: user.id,
    actorUsername: user.username,
    targetId: user.id,
    targetType: 'user',
    message:
      revokedKeys === null
        ? `Duress password used by ${user.username}; key revocation failed, account locked`
        : `Duress password used by ${user.username}; ${revokedKeys.length} device key(s) destroyed, account ` +
          (locked ? 'of the last administrator locked' : 'deleted'),
    ipAddress
  });

  return { deleted: !locked, revokedKeys: revokedKeys || [] };
}

/**
 * Stealth: destroy the hidden compartments of the holder's organisation, with the
 * devices inside them. A holder who may not delete compartments destroys nothing.
 */
async function wipeHiddenCompartments(user, { ipAddress, via = 'login' } = {}) {
  const orgId = orgOf(user);
  const role = await orgRoleOf(user);

  if (!COMPARTMENT_DELETE_ROLES.has(role)) {
    logAuditEvent({
      eventType: 'DURESS_STEALTH_WIPE_REFUSED',
      organizationId: orgId,
      severity: 'critical',
      actorUserId: user.id,
      actorUsername: user.username,
      targetId: orgId,
      targetType: 'organization',
      message: `Duress password used by ${user.username} (${via}); role ${role} may not delete compartments, nothing wiped`,
      ipAddress
    });
    return { compartments: 0, nodes: 0 };
  }

  const pool = getPgPool();
  const nodeRes = await pool.query(
    `SELECT n.id FROM nodes n
       JOIN compartments c ON c.id = ${compartmentOf('n')}
      WHERE c.organization_id = $1 AND c.is_hidden = TRUE`,
    [orgId]
  );
  const nodeIds = nodeRes.rows.map((r) => r.id);

  // Throws before anything is deleted if the keys cannot be revoked.
  await RevocationEngine.revokeNodeKeys(nodeIds, { reason: 'duress_wipe', actorId: user.id });

  if (nodeIds.length > 0) {
    await require('./EnrollmentService').transaction((client) =>
      client.query('DELETE FROM nodes WHERE id = ANY($1::varchar[])', [nodeIds])
    );
  }
  const compRes = await pool.query('DELETE FROM compartments WHERE organization_id = $1 AND is_hidden = TRUE', [orgId]);

  await bumpNetmap();

  logAuditEvent({
    eventType: 'DURESS_STEALTH_WIPE',
    organizationId: orgId,
    severity: 'critical',
    actorUserId: user.id,
    actorUsername: user.username,
    targetId: orgId,
    targetType: 'organization',
    message: `Duress password used by ${user.username} (${via}); ${compRes.rowCount} hidden compartment(s) and ${nodeIds.length} device(s) destroyed`,
    ipAddress
  });

  return { compartments: compRes.rowCount, nodes: nodeIds.length };
}

module.exports = {
  isEnabledFor,
  wipeOwnAccount,
  wipeHiddenCompartments
};
