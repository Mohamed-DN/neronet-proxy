/**
 * Admission of devices: approval, and expiry of their keys (ADR 0045).
 *
 * A device that joins with a pre-auth key is held until an administrator approves it, unless the key was made
 * pre-approved. A held device has a row, an address and a credential, and nothing else: it is quarantined by a
 * database trigger (migration 070), so it is in no netmap, no policy and no relay's list, and the control plane
 * answers it 403. Approving it needs nothing from the device: its next heartbeat is accepted.
 *
 * Expiry is built so that it cannot lock an owner out:
 *   - a device renews by being heard from, so only one that has been silent for its whole lifetime expires;
 *   - exit nodes, relays and gateways of WireGuard profiles never expire on their own;
 *   - a device enrolled before this existed has no expiry;
 *   - right after the control plane starts, silence proves nothing (it may have been off, or restored from an old
 *     backup), so nothing expires by silence during the first hour;
 *   - expiry is a hold like any other: an administrator approves the device and it is back, with the same address.
 */

const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { steadyMs } = require('../utils/steadyClock');
const AclEngine = require('./AclEngine');
const EnrollmentService = require('./EnrollmentService');

const DAY_MS = 86_400_000;
const FALLBACK_LIFETIME_DAYS = 180;
const MAX_LIFETIME_DAYS = 3650;
const START_GRACE_MS = 3_600_000;
// Roles other devices depend on for their own connection.
const INFRASTRUCTURE_ROLES = ['EXIT_BRIDGE', 'RELAY', 'HYBRID'];

const REFUSALS = {
  pending_approval: { code: 'awaiting_approval', error: "this device is waiting for an administrator's approval" },
  key_expired: { code: 'device_key_expired', error: "this device's key has expired: an administrator must approve it" },
  rejected: { code: 'device_rejected', error: 'an administrator refused this device' }
};

class AdmissionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const expiryDisabled = () =>
  String(process.env.SOVEREIGN_DEVICE_KEY_EXPIRY || '')
    .trim()
    .toLowerCase() === 'off';

/** What a held device is told, or null for one that is admitted. */
function refusal(hold) {
  return hold ? REFUSALS[hold] || REFUSALS.pending_approval : null;
}

/** True when the only reason the node is quarantined is its hold. */
function heldOnly(row) {
  return Boolean(row.admission_hold) && row.quarantine_reason === `admission:${row.admission_hold}`;
}

/** A fixed date that has passed. A renewing key is judged by the sweeper alone. */
function pastFixedExpiry(row, now = Date.now()) {
  return Boolean(
    !expiryDisabled() &&
      !row.profile_gateway_endpoint &&
      row.key_expires_at &&
      !row.key_auto_renew &&
      new Date(row.key_expires_at).getTime() <= now
  );
}

/** The admission columns of a device that enrols now. `key` is the pre-auth key it used, null for the fleet token. */
async function forNewDevice(client, organizationId, key) {
  // What the stand-in closed is not known here yet: nobody comes in by themselves until it is (ADR 0097).
  const waits = require('./StandInState').additionsWait();
  // The fleet token is the operator's own configuration of an automated fleet: it admits, as it always did.
  if (!key) return { hold: waits ? 'pending_approval' : null, expiresAt: null, autoRenew: false, lifetimeDays: null };
  const org = (
    await client.query('SELECT require_device_approval, device_key_lifetime_days FROM organizations WHERE id = $1', [
      organizationId
    ])
  ).rows[0];
  const lifetimeDays = org ? org.device_key_lifetime_days : FALLBACK_LIFETIME_DAYS;
  return {
    hold: !waits && ((org && !org.require_device_approval) || key.pre_approved) ? null : 'pending_approval',
    expiresAt: lifetimeDays ? new Date(Date.now() + lifetimeDays * DAY_MS) : null,
    autoRenew: Boolean(lifetimeDays),
    lifetimeDays
  };
}

/**
 * An enrolled device registers again. Returns true when it was let back in, so that its peers must be told.
 * `key` is a pre-auth key this very registration has consumed: a key that was already spent must not be passed,
 * because it authorises nothing any more.
 */
async function onReturn(client, node, key) {
  if (node.admission_hold === 'rejected') {
    throw Object.assign(EnrollmentService.denied(403, REFUSALS.rejected.error), { code: REFUSALS.rejected.code });
  }
  if (node.admission_hold) {
    if (!key || !key.pre_approved) return false;
    await admit(client, node, `preauth_key:${key.id}`);
    return true;
  }
  if (pastFixedExpiry(node)) {
    if (key?.pre_approved) {
      await admit(client, node, `preauth_key:${key.id}`);
      return true;
    }
    await client.query(
      "UPDATE nodes SET admission_hold = 'key_expired', admission_changed_by = 'system', admission_changed_at = NOW() WHERE id = $1",
      [node.id]
    );
    await AclEngine.bumpEpoch('acl', client);
    return false;
  }
  await renew(node, client);
  return false;
}

/** Move a renewing key's expiry forward. Writes at most once a day per device, or four times in a short lifetime. */
async function renew(node, client = null) {
  if (!node.key_auto_renew || !node.key_expires_at || !node.key_lifetime_days || node.admission_hold) return;
  const next = Date.now() + node.key_lifetime_days * DAY_MS;
  const gain = next - new Date(node.key_expires_at).getTime();
  if (gain < Math.min(DAY_MS, (node.key_lifetime_days * DAY_MS) / 4)) return;
  await (client || getPgPool()).query(
    'UPDATE nodes SET key_expires_at = $2 WHERE id = $1 AND key_auto_renew AND admission_hold IS NULL',
    [node.id, new Date(next)]
  );
}

/** Clear the hold and start a new lifetime. The trigger lifts the quarantine if the hold was its only reason. */
async function admit(client, node, by) {
  let expiresAt = null;
  if (node.key_expires_at) {
    const org = (
      await client.query('SELECT device_key_lifetime_days FROM organizations WHERE id = $1', [node.organization_id])
    ).rows[0];
    const days = node.key_lifetime_days || org?.device_key_lifetime_days || FALLBACK_LIFETIME_DAYS;
    const current = new Date(node.key_expires_at);
    // A date an administrator fixed and that has not come yet is not moved by an approval.
    expiresAt = !node.key_auto_renew && current.getTime() > Date.now() ? current : new Date(Date.now() + days * DAY_MS);
  }
  await client.query(
    `UPDATE nodes SET admission_hold = NULL, admission_changed_by = $2, admission_changed_at = NOW(),
            key_expires_at = $3, updated_at = NOW()
      WHERE id = $1`,
    [node.id, by, expiresAt]
  );
  await AclEngine.bumpEpoch('acl', client);
}

/**
 * A device registers only while its owner is active and in the organisation. One whose owner is gone passes to the
 * administrator who approves it, or it would work until its credential ends and then stay out. An approval on the
 * server's command line names nobody: the device then passes to an owner, or to a platform administrator. An app keeps its
 * person: it comes back by signing in.
 */
async function ensureOwner(client, node, actor) {
  if (!node.user_id) return;
  const orgId = node.organization_id || 'org-default';
  const { rows } = await client.query(
    `SELECT 1 FROM users u WHERE u.id = $1 AND u.status = 'active'
        AND (u.role = 'super-admin' OR COALESCE(u.organization_id, 'org-default') = $2
          OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $2))
     UNION ALL SELECT 1 FROM app_sessions WHERE node_id = $3 LIMIT 1`,
    [node.user_id, orgId, node.id]
  );
  if (rows.length > 0) return;
  await client.query(
    `UPDATE nodes SET user_id = heir.id FROM (
       SELECT u.id FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = $3 AND m.role = 'owner'
        WHERE u.status = 'active' AND (u.id = $2 OR m.role IS NOT NULL OR u.role = 'super-admin')
        ORDER BY (u.id = $2) DESC NULLS LAST, m.created_at NULLS LAST, u.id LIMIT 1) heir
      WHERE nodes.id = $1`,
    [node.id, actor.id || null, orgId]
  );
}

/**
 * A block of a person is not undone through their devices: an administrator may not lift one that an owner set, and
 * would do half of it here. Somebody who left the organisation is not meant: their device passes to who approves it.
 */
async function refuseBlocked(client, node) {
  const { rows } = await client.query(
    `SELECT u.username FROM users u JOIN memberships m ON m.user_id = u.id AND m.organization_id = $2
      WHERE u.id = $1 AND u.status = 'suspended'`,
    [node.person_user_id || node.user_id, node.organization_id || 'org-default']
  );
  if (rows.length === 0) return;
  throw new AdmissionError(
    409,
    'person_blocked',
    `This device belongs to ${rows[0].username}, who is blocked: lift the block first`
  );
}

/** The answer itself, for the caller's transaction, which holds the device. */
async function settle(client, node, decision, actor) {
  if (decision === 'approve') {
    // The server's command line names nobody and may do anything: the device then passes to an owner, as below.
    if (actor.id) await refuseBlocked(client, node);
    await admit(client, node, actor.id || actor.username);
    await ensureOwner(client, node, actor);
    return;
  }
  if (node.admission_hold === 'rejected') {
    throw new AdmissionError(409, 'already_rejected', 'This device was already refused');
  }
  await client.query(
    `UPDATE nodes SET admission_hold = 'rejected', admission_changed_by = $2, admission_changed_at = NOW(),
            updated_at = NOW() WHERE id = $1`,
    [node.id, actor.id || actor.username]
  );
}

/** An administrator's answer about a held device: 'approve' or 'reject'. The caller has checked their rights. */
async function decide(nodeId, decision, actor, ip) {
  return EnrollmentService.transaction(async (client, afterCommit) => {
    const node = (await client.query('SELECT * FROM nodes WHERE id = $1 FOR UPDATE', [nodeId])).rows[0];
    if (!node) throw new AdmissionError(404, 'node_not_found', 'Node not found');
    if (!node.admission_hold) {
      throw new AdmissionError(409, 'not_awaiting_approval', 'This device is not waiting for a decision');
    }
    const from = node.admission_hold;
    await settle(client, node, decision, actor);
    const approved = decision === 'approve';
    afterCommit.push(() =>
      logAuditEvent({
        eventType: approved ? 'NODE_APPROVE' : 'NODE_REJECT',
        organizationId: node.organization_id || 'org-default',
        severity: approved ? 'info' : 'warn',
        actorUserId: actor.id,
        actorUsername: actor.username,
        targetId: nodeId,
        targetType: 'node',
        message: `Device ${nodeId} ${approved ? 'approved' : 'refused'} (was ${from})`,
        ipAddress: ip,
        metadata: { from }
      })
    );
    return (await client.query('SELECT * FROM nodes WHERE id = $1', [nodeId])).rows[0];
  });
}

/** Parse the body of PUT /api/nodes/:id/key-expiry into the three columns it sets. */
function parseExpiry(body) {
  const bad = (message) => new AdmissionError(400, 'invalid_key_expiry', message);
  const has = (field) => body && body[field] !== undefined;
  if (has('expires_at') === has('lifetime_days')) throw bad('Send either expires_at or lifetime_days');
  if (has('lifetime_days')) {
    const days = body.lifetime_days;
    if (!Number.isInteger(days) || days < 1 || days > MAX_LIFETIME_DAYS) {
      throw bad(`lifetime_days must be a whole number from 1 to ${MAX_LIFETIME_DAYS}`);
    }
    return { expiresAt: new Date(Date.now() + days * DAY_MS), autoRenew: true, lifetimeDays: days };
  }
  if (body.expires_at === null) return { expiresAt: null, autoRenew: false, lifetimeDays: null };
  const at = typeof body.expires_at === 'string' ? new Date(body.expires_at) : new Date(NaN);
  if (Number.isNaN(at.getTime())) throw bad('expires_at must be a date and time, or null for never');
  if (at.getTime() <= Date.now()) throw bad('expires_at must be in the future');
  if (at.getTime() > Date.now() + MAX_LIFETIME_DAYS * DAY_MS) throw bad('expires_at is too far in the future');
  return { expiresAt: at, autoRenew: false, lifetimeDays: null };
}

async function setKeyExpiry(node, body, actor, ip) {
  const next = parseExpiry(body);
  if (node.profile_gateway_endpoint && next.expiresAt) {
    throw new AdmissionError(
      409,
      'profile_gateway_in_use',
      'This node carries the tunnels of WireGuard profile devices: its key cannot expire'
    );
  }
  const res = await getPgPool().query(
    `UPDATE nodes SET key_expires_at = $2, key_auto_renew = $3, key_lifetime_days = $4, updated_at = NOW()
      WHERE id = $1 RETURNING *`,
    [node.id, next.expiresAt, next.autoRenew, next.lifetimeDays]
  );
  if (!res.rows[0]) throw new AdmissionError(404, 'node_not_found', 'Node not found');
  const until = next.expiresAt ? next.expiresAt.toISOString() : 'never';
  logAuditEvent({
    eventType: 'NODE_KEY_EXPIRY_SET',
    organizationId: node.organization_id || 'org-default',
    severity: 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: node.id,
    targetType: 'node',
    message: `Key of ${node.id} expires: ${until}${next.autoRenew ? ' (renews while the device is in use)' : ''}`,
    ipAddress: ip
  });
  return res.rows[0];
}

/** Hold every device whose key has expired. Safe to run on several instances at once. */
async function sweepExpired({ upSince = null } = {}) {
  if (expiryDisabled()) return [];
  const silenceCounts = (upSince === null ? steadyMs() : Date.now() - upSince) >= START_GRACE_MS;
  const expired = await EnrollmentService.transaction(async (client) => {
    // A device with a WireGuard profile runs no program that could report. The handshakes its gateway sees say that
    // it is in use, and move its expiry as a heartbeat does for the others.
    await client.query(
      `UPDATE nodes SET key_expires_at = last_handshake_at + make_interval(days => key_lifetime_days)
        WHERE device_kind = 'profile' AND key_auto_renew AND admission_hold IS NULL
          AND last_handshake_at + make_interval(days => key_lifetime_days) >
              key_expires_at + LEAST(INTERVAL '1 day', make_interval(days => key_lifetime_days) / 4)`
    );
    const { rows } = await client.query(
      `UPDATE nodes SET admission_hold = 'key_expired', admission_changed_by = 'system', admission_changed_at = NOW()
        WHERE key_expires_at <= NOW() AND admission_hold IS NULL
          AND profile_gateway_endpoint IS NULL
          AND (NOT key_auto_renew OR ($1 AND NOT (role = ANY($2::text[]))))
        RETURNING id, organization_id`,
      [silenceCounts, INFRASTRUCTURE_ROLES]
    );
    if (rows.length > 0) await AclEngine.bumpEpoch('acl', client);
    return rows;
  });
  for (const node of expired) {
    logAuditEvent({
      eventType: 'NODE_KEY_EXPIRED',
      organizationId: node.organization_id || 'org-default',
      severity: 'warn',
      targetId: node.id,
      targetType: 'node',
      message: `The key of ${node.id} expired; an administrator can approve the device again`
    });
    require('./NodeLive').notifyNodeUpdated(node.id);
  }
  return expired.map((n) => n.id);
}

let sweepTimer = null;

function startSweeper(intervalMs = 60_000) {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepExpired().catch((err) => logger.warn(`[ADMISSION] key expiry check failed: ${err.message}`));
    // A revocation that is over tells nobody anything any more, but its row still says who knew the device.
    require('./RevocationEngine')
      .purgeExpired()
      .catch((err) => logger.warn(`Old revocations were not removed: ${err.message}`));
  }, intervalMs);
  sweepTimer.unref();
}

function stopSweeper() {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

module.exports = {
  AdmissionError,
  expiryDisabled,
  INFRASTRUCTURE_ROLES,
  MAX_LIFETIME_DAYS,
  refusal,
  heldOnly,
  pastFixedExpiry,
  forNewDevice,
  onReturn,
  renew,
  settle,
  decide,
  setKeyExpiry,
  sweepExpired,
  startSweeper,
  stopSweeper
};
