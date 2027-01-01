/**
 * Removing a person from an organisation takes away everything they could still use there, in one transaction:
 * their membership, their sessions and signed-in apps, the keys and invitations they made, and their devices, which
 * wait for an administrator like new ones (ADR 0045).
 *
 * Machines other devices depend on (exits, relays, gateways of WireGuard profiles) are not cut off. They pass to an
 * owner of the organisation, or the network would stop with the person who installed them.
 */

const { blockingGroupsOf } = require('./AccessGroups');
const ConnectKeys = require('./ConnectKeys');
const AclEngine = require('./AclEngine');
const AppAuthService = require('./AppAuthService');
const ConsoleSessionService = require('./ConsoleSessionService');
const EnrollmentService = require('./EnrollmentService');
const { INFRASTRUCTURE_ROLES } = require('./DeviceAdmission');
const { nodeVisibility } = require('./FleetVisibility');
const RoleGroups = require('./RoleGroups');
const { NONE, sightOf } = require('./HiddenGroups');
const { retryDeadlock } = require('../utils/retryDeadlock');

const NO_HEIR =
  'This person installed machines the network depends on, and no active owner is left to take them: add an owner first';

class RemovalError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Who takes over the machines: the administrator who removes, if an owner, then another owner, then that administrator. */
async function heirOf(client, owners, actor, leaving) {
  const candidates = [...(owners.includes(actor?.id) ? [actor.id] : []), ...owners, actor?.id].filter(
    (id) => id && id !== leaving
  );
  const { rows } = await client.query("SELECT id FROM users WHERE id = ANY($1::text[]) AND status = 'active'", [
    candidates
  ]);
  return candidates.find((id) => rows.some((r) => r.id === id)) ?? null;
}

/**
 * Takes away what a person has in use in one organisation: their devices wait for an administrator, whoever prepared
 * them. What they prepared for somebody else, and the machines others depend on, pass to one of `heirs` and go on. The
 * keys and invitations they made end, and their file spaces close. For the caller's transaction, which holds
 * the lifecycle lock and changes the epoch afterwards. `hidden` lists those of `held` and `kept` in a hidden group, and
 * `unseen` those of them that are in one hidden from `actor`.
 * `withoutHeir`: with nobody to take them those machines stay as they are, and the rest is taken away all the same.
 */
async function takeEverythingInUse(client, afterCommit, { orgId, userId, actor, heirs, withoutHeir = false }) {
  const machines = await client.query(
    `SELECT id FROM nodes WHERE user_id = $1 AND COALESCE(organization_id, 'org-default') = $2
      AND (role = ANY($3::text[]) OR profile_gateway_endpoint IS NOT NULL OR person_user_id <> $1) FOR UPDATE`,
    [userId, orgId, INFRASTRUCTURE_ROLES]
  );
  const kept = machines.rows.map((r) => r.id);
  if (kept.length > 0) {
    const heir = await heirOf(client, heirs, actor, userId);
    if (!heir && !withoutHeir) throw new RemovalError('no_active_owner', NO_HEIR);
    if (heir) {
      await client.query('UPDATE nodes SET user_id = $2, updated_at = NOW() WHERE id = ANY($1::text[])', [kept, heir]);
    }
  }
  const stopped = await client.query(
    `UPDATE nodes SET admission_hold = COALESCE(admission_hold, 'pending_approval'), admission_changed_by = $3,
            admission_changed_at = NOW(), updated_at = NOW()
      WHERE $1 IN (user_id, person_user_id) AND COALESCE(organization_id, 'org-default') = $2
        AND NOT (id = ANY($4::text[]) OR role = ANY($5::text[]) OR profile_gateway_endpoint IS NOT NULL)
      RETURNING id, admission_hold, quarantine_reason, pass_ends_at`,
    [userId, orgId, actor?.id || null, kept, INFRASTRUCTURE_ROLES]
  );
  // One that was blocked or refused before stays so: it does not wait for anybody. Nor does a pass: the sweep ends it.
  const held = stopped.rows
    .filter(
      (r) =>
        !r.pass_ends_at && r.admission_hold !== 'rejected' && r.quarantine_reason === `admission:${r.admission_hold}`
    )
    .map((r) => r.id);
  // Named apart: what nobody may read of in the log, and what this actor may not be told.
  const concerned = [...held, ...kept];
  const outside = async (sight) => {
    const open = nodeVisibility(sight, {}, 1);
    const { rows } = await client.query(
      `SELECT n.id FROM nodes n ${open.join} WHERE n.id = ANY($1::text[]) AND ${open.where}`,
      [concerned, ...open.params]
    );
    return concerned.filter((id) => !rows.some((r) => r.id === id));
  };
  const hidden = await outside(NONE);
  const unseen = await outside(sightOf(actor));
  await client.query(
    'UPDATE preauth_keys SET revoked_at = NOW() WHERE owner_id = $1 AND organization_id = $2 AND revoked_at IS NULL',
    [userId, orgId]
  );
  await client.query(
    `UPDATE invitations SET revoked_at = NOW(), revoked_by = $3
      WHERE created_by = $1 AND organization_id = $2 AND revoked_at IS NULL AND used_at IS NULL`,
    [userId, orgId, actor?.id || null]
  );
  const spaces = await require('./FileSpaces').closeOf(client, orgId, userId, actor?.id || null);
  for (const { id } of stopped.rows) afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(id));
  return { held, kept, hidden, unseen, spaces };
}

/**
 * Returns null when the person is not a member, otherwise the role they had and what happened to their devices and
 * account. `hidden` and `unseen` list those of `held` and `kept` that are not for everybody's eyes, and not for the
 * actor's (takeEverythingInUse).
 */
async function removeMember(orgId, userId, actor) {
  // Cutting a person off must not fail because somebody was editing one of their devices.
  return retryDeadlock(() =>
    EnrollmentService.transaction(async (client, afterCommit) => {
      const { result, broken } = await RoleGroups.changing(client, { organizationId: orgId, userId }, () =>
        takeOut(client, afterCommit, { orgId, userId, actor })
      );
      afterCommit.push(() => RoleGroups.tellBroken(orgId, userId, broken));
      return result;
    })
  );
}

async function takeOut(client, afterCommit, { orgId, userId, actor }) {
  const owners = await client.query(
    `SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id
          WHERE m.organization_id = $1 AND m.role = 'owner' AND (u.status = 'active' OR u.id = $2)
          ORDER BY m.created_at, m.id FOR UPDATE OF m`,
    [orgId, userId]
  );
  const others = owners.rows.map((r) => r.user_id).filter((id) => id !== userId);
  const isOwner = owners.rows.length > others.length;
  // Read after the lock: whoever asks may have stopped being an owner while this waited.
  if (isOwner && actor?.role !== 'super-admin' && !owners.rows.some((r) => r.user_id === actor?.id)) {
    throw new RemovalError('owner_only', 'Only an owner can remove an owner', 403);
  }
  if (isOwner && others.length === 0) {
    throw new Error('Cannot remove the last owner of the organization');
  }
  const unblocked = await blockingGroupsOf(client, orgId, userId);
  const removed = await client.query(
    'DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2 RETURNING role',
    [orgId, userId]
  );
  if (!removed.rowCount) return null;
  // Whoever is added again starts without the hidden groups they had open.
  await client.query(
    `DELETE FROM hidden_openings o USING compartments c, users u
          WHERE c.id = o.compartment_id AND c.organization_id = $1 AND u.id = $2 AND o.place = u.hidden_place`,
    [orgId, userId]
  );
  // Their devices stop standing for them: an assignment left behind would count again if the account ever came
  // back to the organisation. It is told to the nodes, whose services ask them who is calling.
  const forget = () =>
    client.query(
      `UPDATE nodes SET person_user_id = NULL, person_source = NULLIF(person_source, 'declared')
            WHERE person_user_id = $2 AND COALESCE(organization_id, 'org-default') = $1`,
      [orgId, userId]
    );

  const result = {
    ended_keys: await ConnectKeys.endedNow(client, orgId, userId),
    role: removed.rows[0].role,
    held: [],
    kept: [],
    hidden: [],
    unseen: [],
    account_suspended: false,
    left_blocking: unblocked
  };
  const user = (
    await client.query(
      'SELECT role, status, organization_id, blocked_in_organization_id FROM users WHERE id = $1 FOR UPDATE',
      [userId]
    )
  ).rows[0];
  // An administrator of the platform has every organisation with or without a membership.
  if (!user || user.role === 'super-admin') {
    await forget();
    await AclEngine.bumpEpoch('acl', client);
    return result;
  }

  const { spaces: _, ...taken } = await takeEverythingInUse(client, afterCommit, {
    orgId,
    userId,
    actor,
    heirs: others
  });
  Object.assign(result, taken);
  await forget();
  if (isOwner) await client.query('UPDATE users SET owner_until = NOW() WHERE id = $1', [userId]);

  if ((user.organization_id || 'org-default') === orgId) {
    const other = (
      await client.query('SELECT organization_id FROM memberships WHERE user_id = $1 ORDER BY created_at, id LIMIT 1', [
        userId
      ])
    ).rows[0];
    if (other) {
      await client.query('UPDATE users SET organization_id = $2 WHERE id = $1', [userId, other.organization_id]);
    } else if (user.status === 'active') {
      await client.query("UPDATE users SET status = 'suspended', removed_from_organization_id = $2 WHERE id = $1", [
        userId,
        orgId
      ]);
      result.account_suspended = true;
    } else if (user.blocked_in_organization_id === orgId) {
      // Blocked here before: still to be found among the removed people, and still blocked once put back.
      await client.query(
        'UPDATE users SET removed_from_organization_id = $2, suspended_before_removal = TRUE WHERE id = $1',
        [userId, orgId]
      );
    }
  }
  // Sessions belong to the organisation the person works in. If that is another one, they are not this one's to end.
  if ((user.organization_id || 'org-default') === orgId) {
    await ConsoleSessionService.revokeUserSessionsWithClient(client, userId);
  } else {
    await AppAuthService.suspendUserApps(client, userId, 'sessions_revoked', orgId);
  }
  result.ended_keys = await ConnectKeys.endedNow(client, orgId, userId);
  // Last, after every node: the lock order in AppAuthService.
  await AclEngine.bumpEpoch('acl', client);
  return result;
}

module.exports = { RemovalError, heirOf, removeMember, takeEverythingInUse };
