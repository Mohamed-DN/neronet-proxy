/**
 * Deleting an account or an organisation. The database would remove the rows by itself, and that is not enough:
 * the other devices keep a tunnel to a device until they are told its key is revoked, and an account left without an
 * organisation counts as a member of the default one. So both are done here, each in one transaction that also holds
 * its record in the audit trail.
 */

const { moveAccount } = require('./AccountHome');
const AclEngine = require('./AclEngine');
const ConsoleSessionService = require('./ConsoleSessionService');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const RevocationEngine = require('./RevocationEngine');
const { INFRASTRUCTURE_ROLES } = require('./DeviceAdmission');
const { RemovalError, heirOf } = require('./MemberRemoval');
const { recordAuditEvent, forwardAuditEvent } = require('../utils/audit');
const { retryDeadlock } = require('../utils/retryDeadlock');

const DEFAULT_ORG = 'org-default';

/**
 * Whether this is an administrator of the platform and nobody else could sign in as one. A locked account counts too:
 * with it gone the server would make its first account again. The caller holds the lifecycle lock.
 */
async function isLastAdministrator(client, userId) {
  const { rows } = await client.query(
    `SELECT id, status, password_hash <> 'SSO_MANAGED_ACCOUNT' AS own_way_in FROM users
      WHERE role = 'super-admin' ORDER BY id FOR UPDATE`
  );
  const leaving = rows.find((r) => r.id === userId);
  // Somebody who can come in only through an identity provider does not replace one with a password: without the
  // provider nobody could.
  return (
    Boolean(leaving) &&
    !rows.some((r) => r.id !== userId && r.status === 'active' && (r.own_way_in || !leaving.own_way_in))
  );
}

async function requireAnotherAdministrator(client, userId) {
  if (await isLastAdministrator(client, userId)) {
    throw new RemovalError('last_administrator', 'This is the only administrator of the platform');
  }
}

/** Somebody removed from their only organisation, for a statement about users u. */
const REMOVED = `u.role <> 'super-admin' AND u.removed_from_organization_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)`;

/**
 * Throws for somebody whose account waits for an organisation and for nothing else: opened alone it would work in none,
 * and no list would show it. A block on such an account can be lifted; it goes on waiting.
 */
async function requireOrganisation(client, userId) {
  const { rows } = await client.query(
    `SELECT u.organization_id, u.suspended_before_removal FROM users u WHERE u.id = $1 AND ${REMOVED} FOR UPDATE`,
    [userId]
  );
  if (rows.length === 0) return;
  if (rows[0].organization_id === null) {
    throw new RemovalError('no_organisation', 'The organisation of this person was deleted: add them to another one');
  }
  if (!rows[0].suspended_before_removal) {
    throw new RemovalError('removed', 'This person was removed from their organisation: put them back there');
  }
}

/** Throws for the only owner of an organisation other people use. */
async function requireAnotherOwner(client, userId) {
  const { rows } = await client.query(
    `SELECT m.organization_id FROM memberships m
      WHERE m.user_id = $1 AND m.role = 'owner' AND m.organization_id <> $2
        AND NOT EXISTS (SELECT 1 FROM memberships o JOIN users u ON u.id = o.user_id AND u.status = 'active'
                         WHERE o.organization_id = m.organization_id AND o.role = 'owner' AND o.user_id <> $1)
        AND EXISTS (SELECT 1 FROM memberships o WHERE o.organization_id = m.organization_id AND o.user_id <> $1)
      LIMIT 1`,
    [userId, DEFAULT_ORG]
  );
  if (rows.length > 0) {
    throw new RemovalError(
      'last_owner',
      `This person is the only owner of the organisation ${rows[0].organization_id}: add another owner first`
    );
  }
}

/** What would refuse the deletion of this account if it were tried now, or null. */
async function deletionRefusal(userId) {
  try {
    await EnrollmentService.transaction(async (client) => {
      await requireAnotherAdministrator(client, userId);
      await requireAnotherOwner(client, userId);
    });
    return null;
  } catch (err) {
    if (err instanceof RemovalError) return err;
    throw err;
  }
}

/** Whether anybody else uses this organisation. Accounts without one count as members of the default one. */
async function hasOthers(client, orgId, userId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM users u WHERE u.id <> $2 AND (COALESCE(u.organization_id, '${DEFAULT_ORG}') = $1
        OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $1)) LIMIT 1`,
    [orgId, userId]
  );
  return rowCount > 0;
}

async function anAdministrator(client, exceptId) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE role = 'super-admin' AND status = 'active' AND id <> $1 ORDER BY created_at, id LIMIT 1",
    [exceptId]
  );
  return rows[0]?.id ?? null;
}

/** Whether somebody may be given what belongs to this organisation: one of its people, or an administrator of the platform. */
async function servesThere(client, userId, orgId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM users u WHERE u.id = $1 AND (u.role = 'super-admin' OR COALESCE(u.organization_id, '${DEFAULT_ORG}') = $2
        OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $2))`,
    [userId, orgId]
  );
  return rowCount > 0;
}

/** Removes devices for good: their keys go on the list every other device obeys, then the rows go. */
async function removeDevices(client, ids, { reason, actorId }) {
  if (ids.length === 0) return;
  await RevocationEngine.revokeNodeKeys(ids, { reason, actorId, client });
  await client.query('DELETE FROM nodes WHERE id = ANY($1::text[])', [ids]);
}

/** Everything of an account, and then the account. Returns what was removed and what stays with somebody else. */
async function takeApart(client, afterCommit, { user, actor, nodes, reason }) {
  const userId = user.id;
  const kept = [];
  const unused = [];
  for (const node of nodes.filter((n) => n.depended_on)) {
    const owners = await client.query(
      "SELECT user_id FROM memberships WHERE organization_id = $1 AND role = 'owner' ORDER BY created_at, id",
      [node.organization_id]
    );
    const here = actor && (await servesThere(client, actor.id, node.organization_id));
    let heir = await heirOf(
      client,
      owners.rows.map((r) => r.user_id).filter((id) => id !== userId),
      here ? actor : null,
      userId
    );
    if (!heir && actor && actor.id !== userId && !here) heir = await anAdministrator(client, userId);
    if (!heir && actor?.id === userId) {
      if (!(await hasOthers(client, node.organization_id, userId))) {
        unused.push(node.id);
        continue;
      }
      heir = await anAdministrator(client, userId);
    }
    if (!heir) throw new RemovalError('no_active_owner', 'No active owner is left to take the machines they installed');
    await client.query('UPDATE nodes SET user_id = $2, updated_at = NOW() WHERE id = $1', [node.id, heir]);
    kept.push(node.id);
  }
  const removed = [...nodes.filter((n) => !n.depended_on).map((n) => n.id), ...unused];
  await removeDevices(client, removed, { reason, actorId: actor?.id === userId ? null : actor?.id || null });

  // Those somebody else prepared for them wait for an administrator: nobody uses them any more.
  const { rows: left } = await client.query(
    `UPDATE nodes SET admission_hold = COALESCE(admission_hold, 'pending_approval'), admission_changed_at = NOW(),
            admission_changed_by = $2, updated_at = NOW()
      WHERE person_user_id = $1 AND role <> ALL($3::text[]) AND profile_gateway_endpoint IS NULL RETURNING id`,
    [userId, actor?.id === userId ? null : actor?.id || null, INFRASTRUCTURE_ROLES]
  );
  for (const { id } of left) afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(id));

  // The switch of the platform goes with whoever set it, and the other administrators are told that it is off.
  const { rowCount: hadSwitch } = await client.query(
    "DELETE FROM dead_man_switch WHERE user_id = $1 AND switch_tier = 'owner_global' AND status = 'active'",
    [userId]
  );
  // Their files stay on the file servers. An administrator still has to know whose they are. Where there are none, no name stays.
  await client.query(
    "UPDATE spaces SET person_name = $2 WHERE user_id = $1 AND status IN ('making', 'open', 'closing', 'closed')",
    [userId, user.username]
  );
  // What their opening password opened is open to nobody by it from now on. The groups stay.
  await client.query('DELETE FROM hidden_openings o USING users u WHERE u.id = $1 AND o.place = u.hidden_place', [
    userId
  ]);
  await client.query('DELETE FROM users WHERE id = $1', [userId]);
  return { kept, removed, hadSwitch };
}

const NODES_OF = `SELECT id, COALESCE(organization_id, $2) AS organization_id,
                (role = ANY($3::text[]) OR profile_gateway_endpoint IS NOT NULL
                 OR COALESCE(person_user_id <> $1, FALSE)) AS depended_on
           FROM nodes WHERE user_id = $1 ORDER BY id FOR UPDATE`;

/** Deletes an account inside the caller's erasure, which asks for no other administrator and no other owner. */
async function closeAccount(client, afterCommit, user, { actor, reason }) {
  const { rows: nodes } = await client.query(NODES_OF, [user.id, DEFAULT_ORG, INFRASTRUCTURE_ROLES]);
  return takeApart(client, afterCommit, { user, actor, nodes, reason });
}

/**
 * Deletes an account with its sessions, apps and devices. What others use or the network depends on passes to an owner of
 * its organisation, as when a member is removed; where nobody else is left in it, it goes too. event replaces the record
 * in the audit trail. stillDue is asked first, in the same transaction, for a deletion that a timer asks for: somebody
 * may just have taken it back. Returns null when that is so, and when there is no such account.
 */
async function deleteAccount(userId, actor, { ipAddress, reason = 'account_deleted', event, stillDue } = {}) {
  const done = await retryDeadlock(() =>
    EnrollmentService.transaction(async (client, afterCommit) => {
      if (stillDue && !(await stillDue(client))) return null;
      const nodes = await client.query(NODES_OF, [userId, DEFAULT_ORG, INFRASTRUCTURE_ROLES]);
      const user = (
        await client.query('SELECT id, username, role, organization_id FROM users WHERE id = $1 FOR UPDATE', [userId])
      ).rows[0];
      if (!user) return null;
      await requireAnotherAdministrator(client, userId);
      await requireAnotherOwner(client, userId);

      // A policy test that fails because of it is told after the commit, as for every removal (ADR 0106).
      let gone;
      await require('./MemberStanding').goingOff(
        client,
        afterCommit,
        userId,
        async () => {
          gone = await takeApart(client, afterCommit, { user, actor, nodes: nodes.rows, reason });
        },
        user.username
      );
      const { kept, removed, hadSwitch } = gone;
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
        metadata: { removed, kept },
        ...event
      });
      const off =
        hadSwitch > 0 &&
        (await recordAuditEvent(client, {
          eventType: 'NUKE_SWITCH_OFF',
          organizationId: null,
          severity: 'critical',
          actorUserId: actor?.id,
          actorUsername: actor?.username,
          message: `Dead man's switch of the platform turned off: the account of ${user.username}, who had set it, was deleted`,
          ipAddress
        }));
      return { user, removed, kept, record, off };
    })
  );
  if (done) forwardAuditEvent(done.record);
  if (done?.off) forwardAuditEvent(done.off);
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
      // Whoever imposes one locks this row too, so none can come in between.
      if (await CryptoShreddingService.hasActiveLegalHold(orgId, client)) {
        throw new RemovalError('legal_hold', 'A legal hold is active on this organisation: release it first');
      }
      // With the organisation its file servers are forgotten here, and nobody could close these any more.
      await client.query('SELECT 1 FROM space_providers WHERE organization_id = $1 ORDER BY id FOR UPDATE', [orgId]);
      const { rowCount: open } = await client.query(
        `SELECT 1 FROM spaces s JOIN space_providers p ON p.id = s.provider_id
          WHERE p.organization_id = $1 AND s.status IN ('making', 'open', 'closing') LIMIT 1`,
        [orgId]
      );
      if (open > 0) {
        throw new RemovalError(
          'open_spaces',
          'File spaces of this organisation are still open: close them, or remove its file servers first'
        );
      }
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
        await moveAccount(client, person.id, other?.organization_id ?? null);
        if (!other && person.role !== 'super-admin') {
          await client.query(
            `UPDATE users SET removed_from_organization_id = $2, suspended_before_removal = (status <> 'active'),
                    status = CASE WHEN status = 'active' THEN 'suspended' ELSE status END WHERE id = $1`,
            [person.id, orgId]
          );
          if (person.status === 'active') suspended.push(person.id);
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

module.exports = {
  closeAccount,
  deleteAccount,
  deleteOrganization,
  deletionRefusal,
  isLastAdministrator,
  requireAnotherAdministrator,
  REMOVED,
  requireOrganisation
};
