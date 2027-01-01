const { getPgPool, transaction: inTransaction } = require('../db/index');
const logger = require('../utils/logger');
const { NOT_A_JUDGEMENT, isAdministrator } = require('../utils/quarantine');

// Shared with destruction governance. Keep this in the core: enrollment must not
// depend on an optional destruction module being installed or enabled.
const LIFECYCLE_LOCK_ID = 7429149;

function denied(status, message) {
  return Object.assign(new Error(message), { status });
}

async function transaction(operation) {
  const afterCommit = [];
  const result = await inTransaction(async (client) => {
    // Exclusive also serializes concurrent registrations of the same identity:
    // both must return the address actually stored by the first enrollment.
    await client.query('SELECT pg_advisory_xact_lock($1)', [LIFECYCLE_LOCK_ID]);
    return operation(client, afterCommit);
  });
  for (const notify of afterCommit) {
    try {
      await notify();
    } catch (err) {
      logger.error(`Enrollment committed; notification failed: ${err.message}`);
    }
  }
  return result;
}

// The provider clause of runs_organisation() (migration 146), for people of any role: members own keys too.
async function refusedByProvider(client, userId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM users u JOIN organization_oidc_configs c ON c.id = u.oidc_idp_id AND c.strict
      WHERE u.id = $1 AND u.role <> 'super-admin' AND u.provider_refused_at IS NOT NULL AND u.oidc_sub IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM memberships o
                         WHERE o.user_id = u.id AND o.role = 'owner' AND o.organization_id = c.organization_id)`,
    [userId]
  );
  return rowCount > 0;
}

async function authorizeOwner(client, ownerId, organizationId, { consoleActor = false, newDevice = true } = {}) {
  const organization = await client.query(
    // FOR UPDATE also excludes a new membership through its foreign key. An
    // absent legacy membership cannot become read-only after authorization but
    // before the node INSERT while this organization lock remains held.
    'SELECT id, destroyed_at FROM organizations WHERE id = $1 FOR UPDATE',
    [organizationId]
  );
  if (!organization.rowCount || organization.rows[0].destroyed_at) {
    throw denied(403, 'Organization is not available for enrollment');
  }
  const result = await client.query(
    'SELECT id, username, role, status, organization_id FROM users WHERE id = $1 FOR NO KEY UPDATE',
    [ownerId]
  );
  const user = result.rows[0];
  if (!user || user.status !== 'active') throw denied(403, 'Enrollment owner is not active');
  // Only for a new device: a block at the provider does not remove the enrolled ones.
  if (newDevice && (await refusedByProvider(client, ownerId))) {
    throw denied(403, 'Enrollment owner has no access at the identity provider');
  }
  const membership = await client.query(
    'SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR UPDATE',
    [ownerId, organizationId]
  );
  const ownOrganization = user.organization_id || 'org-default';
  if (
    user.role !== 'super-admin' &&
    (consoleActor ? ownOrganization !== organizationId : ownOrganization !== organizationId && !membership.rowCount)
  ) {
    throw denied(403, 'Enrollment owner does not belong to this organization');
  }
  // Preserve the existing legacy-account fallback; no membership is fabricated.
  const orgRole = user.role === 'super-admin' ? 'owner' : membership.rows[0]?.role || user.role;
  if (consoleActor && (orgRole === 'auditor' || orgRole === 'viewer')) {
    throw denied(403, 'Forbidden: read-only role cannot create nodes');
  }
  return { ...user, organization_id: organizationId, org_role: orgRole };
}

async function authorizeConsole(client, actor, organizationIdAtIssue = actor.organization_id || 'org-default') {
  // Enrollment remains bound to the signed tenant context, even when request
  // authorization has refreshed the actor's current organization from PostgreSQL.
  return authorizeOwner(client, actor.id, organizationIdAtIssue, { consoleActor: true });
}

/**
 * Whether an administrator has blocked a device of this person, who then may not add another by any way: it would undo the block.
 * A block that the risk engine set by itself does not count (the score can recover). `actor` is what authorizeOwner answers.
 */
async function hasBlockedDevice(client, actor) {
  if (isAdministrator(actor)) return false;
  const { rowCount } = await client.query(
    `SELECT 1 FROM nodes WHERE user_id = $1 AND COALESCE(organization_id, 'org-default') = $2
        AND is_quarantined AND pass_ends_at IS NULL
        AND NOT (COALESCE(quarantine_reason, '') = ANY($3::text[])) LIMIT 1`,
    [actor.id, actor.organization_id || 'org-default', NOT_A_JUDGEMENT]
  );
  return rowCount > 0;
}

const BLOCKED_DEVICE = 'You have a blocked device; an administrator must unblock it before you add another.';

async function mayAddDevice(client, actor) {
  if (await hasBlockedDevice(client, actor)) {
    throw Object.assign(denied(409, BLOCKED_DEVICE), { code: 'owner_has_blocked_device' });
  }
}

module.exports = {
  transaction,
  authorizeOwner,
  authorizeConsole,
  hasBlockedDevice,
  mayAddDevice,
  BLOCKED_DEVICE,
  denied,
  refusedByProvider,
  LIFECYCLE_LOCK_ID
};
