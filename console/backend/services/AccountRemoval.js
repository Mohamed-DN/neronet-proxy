/**
 * Deleting an account or an organisation. The database would remove the rows by itself, and that is not enough:
 * the other devices keep a tunnel to a device until they are told its key is revoked, and an account left without an
 * organisation counts as a member of the default one. So both are done here, each in one transaction that also holds
 * its record in the audit trail.
 */

const AclEngine = require('./AclEngine');
const ConsoleSessionService = require('./ConsoleSessionService');
const EnrollmentService = require('./EnrollmentService');
const RevocationEngine = require('./RevocationEngine');
const { INFRASTRUCTURE_ROLES } = require('./DeviceAdmission');
const { RemovalError, heirOf } = require('./MemberRemoval');
const { recordAuditEvent, forwardAuditEvent } = require('../utils/audit');
const { retryDeadlock } = require('../utils/retryDeadlock');

const DEFAULT_ORG = 'org-default';

/** Throws when the platform would be left without an administrator who can sign in. The caller holds the lifecycle lock. */
async function requireAnotherAdministrator(client, userId) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE role = 'super-admin' AND status = 'active' ORDER BY id FOR UPDATE"
  );
  if (rows.some((r) => r.id === userId) && rows.length === 1) {
    throw new RemovalError('last_administrator', 'This is the only active administrator of the platform');
  }
}

/** Removes devices for good: their keys go on the list every other device obeys, then the rows go. */
async function removeDevices(client, ids, { reason, actorId }) {
  if (ids.length === 0) return;
  await RevocationEngine.revokeNodeKeys(ids, { reason, actorId, client });
  await client.query('DELETE FROM nodes WHERE id = ANY($1::text[])', [ids]);
}

/**
 * Deletes an account with its sessions, apps and devices. Machines the network depends on pass to an owner of their
 * organisation, as when a member is removed. Returns null when there is no such account.
 */
async function deleteAccount(userId, actor, { ipAddress } = {}) {
  const done = await retryDeadlock(() =>
    EnrollmentService.transaction(async (client) => {
      const nodes = await client.query(
        `SELECT id, COALESCE(organization_id, $2) AS organization_id,
                (role = ANY($3::text[]) OR profile_gateway_endpoint IS NOT NULL) AS depended_on
           FROM nodes WHERE user_id = $1 ORDER BY id FOR UPDATE`,
        [userId, DEFAULT_ORG, INFRASTRUCTURE_ROLES]
      );
      const user = (
        await client.query('SELECT id, username, role, organization_id FROM users WHERE id = $1 FOR UPDATE', [userId])
      ).rows[0];
      if (!user) return null;
      if (user.role === 'super-admin') await requireAnotherAdministrator(client, userId);

      const alone = await client.query(
        `SELECT m.organization_id FROM memberships m
          WHERE m.user_id = $1 AND m.role = 'owner' AND m.organization_id <> $2
            AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.organization_id = m.organization_id
                              AND o.role = 'owner' AND o.user_id <> $1)
            AND EXISTS (SELECT 1 FROM memberships o WHERE o.organization_id = m.organization_id AND o.user_id <> $1)
          LIMIT 1`,
        [userId, DEFAULT_ORG]
      );
      if (alone.rowCount > 0) {
        throw new RemovalError(
          'last_owner',
          `This person is the only owner of the organisation ${alone.rows[0].organization_id}: add another owner first`
        );
      }

      const kept = [];
      for (const node of nodes.rows.filter((n) => n.depended_on)) {
        const owners = await client.query(
          "SELECT user_id FROM memberships WHERE organization_id = $1 AND role = 'owner' ORDER BY created_at, id",
          [node.organization_id]
        );
        const heir = await heirOf(
          client,
          owners.rows.map((r) => r.user_id).filter((id) => id !== userId),
          actor,
          userId
        );
        if (!heir)
          throw new RemovalError('no_active_owner', 'No active owner is left to take the machines they installed');
        await client.query('UPDATE nodes SET user_id = $2, updated_at = NOW() WHERE id = $1', [node.id, heir]);
        kept.push(node.id);
      }
      const removed = nodes.rows.filter((n) => !n.depended_on).map((n) => n.id);
      await removeDevices(client, removed, { reason: 'account_deleted', actorId: actor?.id || null });

      await client.query('DELETE FROM users WHERE id = $1', [userId]);
      await AclEngine.bumpEpoch('acl', client);
      const record = await recordAuditEvent(client, {
        eventType: 'USER_DELETE',
        organizationId: user.organization_id,
        severity: 'warn',
        actorUserId: actor?.id,
        actorUsername: actor?.username,
        targetId: userId,
        targetType: 'user',
        message:
          `User ${user.username} (${userId}) deleted by ${actor?.username}: ` +
          `${removed.length} devices revoked, ${kept.length} machines others depend on passed to an owner`,
        ipAddress,
        metadata: { removed, kept }
      });
      return { user, removed, kept, record };
    })
  );
  if (done) forwardAuditEvent(done.record);
  return done;
}

/**
 * Deletes an organisation with its devices. Its people go on in another organisation they belong to; whoever has none
 * is suspended, as when they are removed from their last one, and can be added to another. Returns null when there is
 * no such organisation.
 */
async function deleteOrganization(orgId, actor, { ipAddress } = {}) {
  const done = await retryDeadlock(() =>
    EnrollmentService.transaction(async (client) => {
      const org = (await client.query('SELECT id, name FROM organizations WHERE id = $1 FOR UPDATE', [orgId])).rows[0];
      if (!org) return null;
      const nodes = await client.query('SELECT id FROM nodes WHERE organization_id = $1 ORDER BY id FOR UPDATE', [
        orgId
      ]);
      const removed = nodes.rows.map((r) => r.id);
      await removeDevices(client, removed, { reason: 'organization_deleted', actorId: actor?.id || null });

      const people = await client.query(
        'SELECT id, role, status FROM users WHERE organization_id = $1 ORDER BY id FOR UPDATE',
        [orgId]
      );
      const suspended = [];
      for (const person of people.rows) {
        const other = (
          await client.query(
            `SELECT organization_id FROM memberships WHERE user_id = $1 AND organization_id <> $2
              ORDER BY created_at, id LIMIT 1`,
            [person.id, orgId]
          )
        ).rows[0];
        if (other) {
          await client.query('UPDATE users SET organization_id = $2 WHERE id = $1', [person.id, other.organization_id]);
        } else if (person.role !== 'super-admin' && person.status === 'active') {
          await client.query("UPDATE users SET status = 'suspended', removed_from_organization_id = $2 WHERE id = $1", [
            person.id,
            orgId
          ]);
          suspended.push(person.id);
        }
        await ConsoleSessionService.revokeUserSessionsWithClient(client, person.id);
      }

      await client.query('DELETE FROM organizations WHERE id = $1', [orgId]);
      await AclEngine.bumpEpoch('acl', client);
      const record = await recordAuditEvent(client, {
        eventType: 'ORG_DELETE',
        organizationId: orgId,
        severity: 'warn',
        actorUserId: actor?.id,
        actorUsername: actor?.username,
        targetId: orgId,
        targetType: 'organization',
        message:
          `Organization ${org.name} (${orgId}) deleted: ${removed.length} devices revoked, ` +
          `${suspended.length} accounts without another organisation suspended`,
        ipAddress,
        metadata: { removed, suspended }
      });
      return { ...org, removed, suspended, record };
    })
  );
  if (done) forwardAuditEvent(done.record);
  return done;
}

module.exports = { deleteAccount, deleteOrganization, requireAnotherAdministrator };
