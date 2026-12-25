/**
 * What an owner or administrator does about a person who stays in the organisation: block them and lift it again, and
 * take away an authenticator they lost. Each in one transaction that also holds its record in the audit trail.
 *
 * A block is on the account, because sessions and sign-ins are. So whoever is not an administrator of the platform can
 * block only a person who belongs to no other organisation.
 */

const AccountRemoval = require('./AccountRemoval');
const AclEngine = require('./AclEngine');
const ConsoleSessionService = require('./ConsoleSessionService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const { RemovalError, takeEverythingInUse } = require('./MemberRemoval');
const { recordAuditEvent, forwardAuditEvent } = require('../utils/audit');
const { retryDeadlock } = require('../utils/retryDeadlock');

const refuse = (code, message, status = 409) => {
  throw new RemovalError(code, message, status);
};

/** The person and what the caller is, both read under the lock. Throws when it is not the caller's to decide. */
async function subject(client, orgId, userId, actor) {
  const { rows } = await client.query(
    `SELECT u.*, m.role AS org_role,
            EXISTS (SELECT 1 FROM memberships o WHERE o.user_id = u.id AND o.organization_id <> $1) AS elsewhere
       FROM users u JOIN memberships m ON m.user_id = u.id AND m.organization_id = $1
      WHERE u.id = $2 FOR UPDATE OF u, m`,
    [orgId, userId]
  );
  const person = rows[0];
  if (!person) refuse('not_a_member', 'Member not found', 404);
  if (person.id === actor.id) refuse('own_account', 'This cannot be done to your own account', 403);
  if (actor.role === 'super-admin') return { person, platform: true };

  // Whoever asks may have stopped being an owner while this waited.
  const { rows: mine } = await client.query(
    `SELECT m.role FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND m.user_id = $2 AND u.status = 'active'`,
    [orgId, actor.id]
  );
  const role = mine[0]?.role;
  if (!['owner', 'admin'].includes(role)) refuse('not_allowed', 'Only an owner or administrator can do this', 403);
  if (person.role === 'super-admin') refuse('platform_administrator', 'This is an administrator of the platform', 403);
  if (person.org_role === 'owner' && role !== 'owner') {
    refuse('owner_only', 'Only an owner can do this to an owner', 403);
  }
  if (person.elsewhere) {
    refuse('belongs_elsewhere', 'This account is in use elsewhere: only a platform administrator can do this');
  }
  return { person, platform: false, role };
}

const record = (client, actor, orgId, person, event) =>
  recordAuditEvent(client, {
    organizationId: orgId,
    severity: 'warn',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: person.id,
    targetType: 'user',
    ...event
  });

/** Runs `work` in one transaction and passes its audit record on after the commit. */
async function decide(work) {
  const { audit, ...result } = await retryDeadlock(() => EnrollmentService.transaction(work));
  forwardAuditEvent(audit);
  return result;
}

/** Ends the sessions and signed-in apps of a person and stops their devices, until somebody lifts it. */
function block(orgId, userId, actor, { ipAddress } = {}) {
  return decide(async (client, afterCommit) => {
    const { person, platform } = await subject(client, orgId, userId, actor);
    if (person.status !== 'active') refuse('already_blocked', 'This account is not active');
    await AccountRemoval.requireAnotherAdministrator(client, userId);
    const taken = await suspendWithClient(client, afterCommit, userId, actor);
    await client.query('UPDATE users SET blocked_in_organization_id = $2 WHERE id = $1', [
      userId,
      platform ? null : orgId
    ]);
    const { hidden, ...all } = taken;
    const open = (ids) => ids.filter((id) => !hidden.includes(id));
    const told = { held: open(all.held), kept: open(all.kept) };
    const audit = await record(client, actor, orgId, person, {
      eventType: 'ACCOUNT_BLOCK',
      message:
        `${person.username} blocked by ${actor.username}: sessions ended, ${told.held.length} devices now wait for ` +
        `approval, ${told.kept.length} machines others depend on passed to an owner`,
      metadata: told,
      ipAddress
    });
    return { audit, ...((actor.compartment_access || actor.access_tier) === 'root' ? all : told) };
  });
}

/**
 * Suspends an account and everything of it that is in use, in every organisation. For the caller's transaction, which
 * holds the lifecycle lock and has checked that it may be done.
 */
async function suspendWithClient(client, afterCommit, userId, actor, status = 'suspended') {
  const { rows: places } = await client.query(
    `SELECT organization_id FROM memberships WHERE user_id = $1
      UNION SELECT COALESCE(organization_id, 'org-default') FROM nodes WHERE user_id = $1
      UNION SELECT organization_id FROM preauth_keys WHERE owner_id = $1 AND revoked_at IS NULL
      ORDER BY 1`,
    [userId]
  );
  const taken = { held: [], kept: [], hidden: [] };
  for (const { organization_id: place } of places) {
    const { rows: owners } = await client.query(
      "SELECT user_id FROM memberships WHERE organization_id = $1 AND role = 'owner' ORDER BY created_at, id",
      [place]
    );
    const part = await takeEverythingInUse(client, afterCommit, {
      orgId: place,
      userId,
      actor,
      heirs: owners.map((r) => r.user_id).filter((id) => id !== userId)
    });
    for (const list of ['held', 'kept', 'hidden']) taken[list].push(...part[list]);
  }
  await client.query('UPDATE users SET status = $2, updated_at = NOW() WHERE id = $1', [userId, status]);
  await ConsoleSessionService.revokeUserSessionsWithClient(client, userId);
  // Last, after every node: the lock order in AppAuthService.
  await AclEngine.bumpEpoch('acl', client);
  return taken;
}

/**
 * Lets a blocked person sign in again. Nothing else comes back by itself: their devices wait for an approval, their
 * apps sign in again, and a closed file space is opened on the file server. The names of those spaces are the answer.
 */
function unblock(orgId, userId, actor, { ipAddress } = {}) {
  return decide(async (client) => {
    const { person, platform } = await subject(client, orgId, userId, actor);
    if (person.status !== 'suspended') refuse('not_blocked', 'This account is not blocked');
    if (!platform && person.blocked_in_organization_id !== orgId) {
      refuse('blocked_by_platform', 'An administrator of the platform blocked this account', 403);
    }
    await client.query(
      `UPDATE users SET status = 'active', blocked_in_organization_id = NULL, updated_at = NOW() WHERE id = $1`,
      [userId]
    );
    const { rows: spaces } = await client.query(
      `SELECT s.name FROM spaces s JOIN space_providers p ON p.id = s.provider_id
        WHERE s.user_id = $1 AND p.organization_id = $2 AND s.status IN ('closing', 'closed') ORDER BY s.name`,
      [userId, orgId]
    );
    const { rows: waiting } = await client.query(
      `SELECT id FROM nodes WHERE user_id = $1 AND COALESCE(organization_id, 'org-default') = $2
          AND admission_hold = 'pending_approval'`,
      [userId, orgId]
    );
    const audit = await record(client, actor, orgId, person, {
      eventType: 'ACCOUNT_UNBLOCK',
      message: `${person.username} may sign in again, by ${actor.username}`,
      ipAddress
    });
    return { audit, waiting: waiting.length, spaces: spaces.map((s) => s.name) };
  });
}

/** Takes the authenticator away and ends every session. The password alone then opens nothing but a new enrolment. */
async function dropAuthenticator(client, person, by) {
  await client.query(
    `UPDATE users SET totp_enabled = FALSE, totp_secret = NULL, totp_recovery_codes = '[]'::jsonb,
            totp_last_used_step = NULL, authenticator_reset_at = NOW(), authenticator_reset_by = $2,
            -- Whoever did this and the person do not count as two people for a day, as with a password chosen for them.
            authority_since = NOW(),
            password_set_by_other_at = CASE WHEN password_hash = 'SSO_MANAGED_ACCOUNT' THEN password_set_by_other_at
                                            ELSE NOW() END,
            updated_at = NOW()
      WHERE id = $1`,
    [person.id, by]
  );
  await ConsoleSessionService.revokeUserSessionsWithClient(client, person.id);
}

/**
 * For a member who lost their authenticator and the recovery codes. Only an owner, with a second factor of their own,
 * and never for an owner or an administrator of the platform: those are helped on the server
 * (scripts/reset-authenticator.js). The caller's password was checked before.
 */
async function resetAuthenticator(orgId, userId, actor, proof, { ipAddress } = {}) {
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  // "Not required" is not enough here: the caller must have shown one.
  if (prepared.state === 'ok' || prepared.state === 'setup') {
    refuse('own_authenticator_needed', 'Set up an authenticator for your own account first', 403);
  }
  return decide(async (client) => {
    const { person, platform, role } = await subject(client, orgId, userId, actor);
    if (!platform && role !== 'owner') refuse('owner_only', 'Only an owner can do this', 403);
    if (person.role === 'super-admin') {
      refuse('platform_administrator', 'This is an administrator of the platform', 403);
    }
    const { rowCount: owns } = await client.query("SELECT 1 FROM memberships WHERE user_id = $1 AND role = 'owner'", [
      userId
    ]);
    if (owns > 0) refuse('is_an_owner', 'The authenticator of an owner is reset on the server', 403);
    if (!person.totp_enabled) refuse('no_authenticator', 'This account has no authenticator');
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') refuse(`second_factor_${shown}`, 'A code of your own authenticator is needed', 400);
    await dropAuthenticator(client, person, actor.username);
    const audit = await record(client, actor, orgId, person, {
      eventType: 'AUTH_MFA_RESET',
      severity: 'critical',
      message: `The authenticator of ${person.username} was taken away by ${actor.username}: a new one is set up at the next sign-in`,
      ipAddress
    });
    return { audit };
  });
}

module.exports = { block, unblock, suspendWithClient, resetAuthenticator, dropAuthenticator };
