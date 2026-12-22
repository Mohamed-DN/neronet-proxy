/**
 * Removing a person from an organisation takes away everything they could still use there, in one transaction:
 * their membership, their sessions and signed-in apps, the keys and invitations they made, and their devices, which
 * wait for an administrator like new ones (ADR 0045).
 *
 * Machines other devices depend on (exits, relays, gateways of WireGuard profiles) are not cut off. They pass to an
 * owner of the organisation, or the network would stop with the person who installed them.
 */

const AclEngine = require('./AclEngine');
const ConsoleSessionService = require('./ConsoleSessionService');
const EnrollmentService = require('./EnrollmentService');
const { INFRASTRUCTURE_ROLES } = require('./DeviceAdmission');

/** Returns null when the person is not a member, otherwise what happened to their devices and account. */
async function removeMember(orgId, userId, actor) {
  return EnrollmentService.transaction(async (client, afterCommit) => {
    const owners = await client.query(
      "SELECT user_id FROM memberships WHERE organization_id = $1 AND role = 'owner' ORDER BY created_at, id FOR UPDATE",
      [orgId]
    );
    const heirs = owners.rows.map((r) => r.user_id).filter((id) => id !== userId);
    if (owners.rows.length > heirs.length && heirs.length === 0) {
      throw new Error('Cannot remove the last owner of the organization');
    }
    const removed = await client.query(
      'DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2 RETURNING organization_id',
      [orgId, userId]
    );
    if (!removed.rowCount) return null;

    const result = { held: [], kept: [], account_suspended: false };
    const user = (
      await client.query('SELECT role, status, organization_id FROM users WHERE id = $1 FOR UPDATE', [userId])
    ).rows[0];
    // An administrator of the platform has every organisation with or without a membership.
    if (!user || user.role === 'super-admin') return result;

    const kept = await client.query(
      `UPDATE nodes SET user_id = COALESCE($3, user_id), updated_at = NOW()
        WHERE user_id = $1 AND organization_id = $2
          AND (role = ANY($4::text[]) OR profile_gateway_endpoint IS NOT NULL) RETURNING id`,
      [userId, orgId, heirs.includes(actor?.id) ? actor.id : (heirs[0] ?? null), INFRASTRUCTURE_ROLES]
    );
    result.kept = kept.rows.map((r) => r.id);
    const held = await client.query(
      `UPDATE nodes SET admission_hold = COALESCE(admission_hold, 'pending_approval'), admission_changed_by = $3,
              admission_changed_at = NOW(), updated_at = NOW()
        WHERE user_id = $1 AND organization_id = $2 AND NOT (id = ANY($4::text[])) RETURNING id`,
      [userId, orgId, actor?.id || null, result.kept]
    );
    result.held = held.rows.map((r) => r.id);
    await client.query(
      'UPDATE preauth_keys SET revoked_at = NOW() WHERE owner_id = $1 AND organization_id = $2 AND revoked_at IS NULL',
      [userId, orgId]
    );
    await client.query(
      `UPDATE invitations SET revoked_at = NOW(), revoked_by = $3
        WHERE created_by = $1 AND organization_id = $2 AND revoked_at IS NULL AND used_at IS NULL`,
      [userId, orgId, actor?.id || null]
    );

    if ((user.organization_id || 'org-default') === orgId) {
      const other = (
        await client.query(
          'SELECT organization_id FROM memberships WHERE user_id = $1 ORDER BY created_at, id LIMIT 1',
          [userId]
        )
      ).rows[0];
      if (other) {
        await client.query('UPDATE users SET organization_id = $2 WHERE id = $1', [userId, other.organization_id]);
      } else if (user.status === 'active') {
        await client.query("UPDATE users SET status = 'suspended', removed_from_organization_id = $2 WHERE id = $1", [
          userId,
          orgId
        ]);
        result.account_suspended = true;
      }
    }
    await ConsoleSessionService.revokeUserSessionsWithClient(client, userId);
    await AclEngine.bumpEpoch('acl', client);
    for (const id of result.held) afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(id));
    return result;
  });
}

module.exports = { removeMember };
