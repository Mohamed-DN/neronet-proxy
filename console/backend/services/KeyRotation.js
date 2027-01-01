/**
 * Replacing a node's key without replacing the node (ADR 0046).
 *
 * The control plane asks through the heartbeat; the node makes the new key itself and proves it holds both. The
 * id, the address and every rule that names the node stay. The old key is retired: it is refused for ever, with an
 * answer of its own (`key_rotated`), because a node that never heard that its rotation succeeded needs to tell that
 * case from being revoked.
 */

const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { normalisePublicKeyHex, publicKeyForms } = require('../utils/crypto');
const AclEngine = require('./AclEngine');
const ControlPlaneKeyService = require('./ControlPlaneKeyService');
const SignedDeviceList = require('./SignedDeviceList');
const EnrollmentService = require('./EnrollmentService');
const NodeCredentialService = require('./NodeCredentialService');
const RevocationEngine = require('./RevocationEngine');

// What a node announces when it can replace its key (pkg/meshnode/rotation.go).
const CAPABILITY = 'key-rotation-v1';
const DAY_MS = 86_400_000;
const MINUTES_PER_DAY = 1440;
const WINDOW_MINUTES = 10;

class RotationError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const supports = (node) => Array.isArray(node.node_capabilities) && node.node_capabilities.includes(CAPABILITY);

/** Why this node's key cannot be replaced, or null. */
function obstacle(node) {
  if ((node.device_kind || 'mesh') !== 'mesh' || !node.id.startsWith('pk_')) {
    return new RotationError(409, 'rotation_unsupported', 'This device was added in the console: add it again instead');
  }
  if (node.profile_gateway_endpoint) {
    return new RotationError(
      409,
      'profile_gateway_in_use',
      "This node's key is written in the WireGuard profiles of the devices it serves: replacing it would cut them off"
    );
  }
  if (!supports(node)) {
    return new RotationError(409, 'rotation_unsupported', 'This device cannot replace its own key');
  }
  return null;
}

/**
 * Whether to ask the node, on this heartbeat, for a new key. An administrator's request is asked at once. A key
 * that reached the organisation's age is asked for in the node's own ten minutes of the day, so that a fleet
 * enrolled on one day does not drop all its tunnels together. After a day it is asked for at any time: the device
 * is one that is off at that hour.
 */
function due(node, now = Date.now()) {
  if (obstacle(node)) return false;
  if (node.key_rotation_requested_at) return true;
  const days = node.device_key_rotation_days;
  if (!days) return false;
  const since = new Date(node.key_rotated_at || node.created_at).getTime();
  const from = Math.max(since + days * DAY_MS, new Date(node.device_key_rotation_since || 0).getTime());
  if (!(now >= from)) return false;
  if (now - from >= DAY_MS) return true;
  const slot = crypto.createHash('sha256').update(node.id).digest().readUInt32BE(0) % MINUTES_PER_DAY;
  const minute = Math.floor(now / 60_000) % MINUTES_PER_DAY;
  return (minute - slot + MINUTES_PER_DAY) % MINUTES_PER_DAY < WINDOW_MINUTES;
}

/** Whether to ask now. A key on a signed list (ADR 0047) is not replaced by age: the node would drop out until the owner signs again. */
async function wanted(node) {
  if (!due(node)) return false;
  return (
    Boolean(node.key_rotation_requested_at) || !(await SignedDeviceList.inUse(node.organization_id || 'org-default'))
  );
}

/** The node that gave this key up, or null. */
async function retiredFrom(publicKeyHex, client) {
  const { rows } = await client.query('SELECT node_id FROM node_key_history WHERE public_key_hex = $1', [
    String(publicKeyHex).toLowerCase()
  ]);
  return rows[0]?.node_id ?? null;
}

/**
 * Replace the key of an authenticated node. `node` is the node its credential names. One nonce serves both proofs;
 * each covers the other key, so neither can be used for another pair or for a registration.
 */
async function rotate(node, body, ip) {
  const newKey = String(body.new_public_key_hex || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(newKey)) {
    throw new RotationError(400, 'invalid_key', 'new_public_key_hex must be 64 hex characters');
  }
  if (!(await ControlPlaneKeyService.consumeChallenge(body.nonce))) {
    throw new RotationError(401, 'invalid_challenge', 'invalid or expired challenge nonce');
  }
  return EnrollmentService.transaction(async (client, afterCommit) => {
    const row = (await client.query('SELECT * FROM nodes WHERE id = $1 FOR UPDATE', [node.id])).rows[0];
    const oldKey = row && normalisePublicKeyHex(row.public_key);
    // The credential was checked before the lock: a block or another rotation may have come in between.
    const live = await client.query('SELECT 1 FROM node_credentials WHERE id = $1 AND revoked_at IS NULL', [
      node.credentialId
    ]);
    if (!oldKey || row.is_quarantined || live.rowCount === 0) {
      throw new RotationError(401, 'not_authorised', 'this node may not replace its key now');
    }
    const why = obstacle(row);
    if (why) throw why;
    const isApp = await client.query('SELECT 1 FROM app_sessions WHERE node_id = $1 LIMIT 1', [node.id]);
    if (isApp.rowCount > 0) {
      throw new RotationError(409, 'rotation_unsupported', 'An app replaces its key by signing in again');
    }
    if (
      !ControlPlaneKeyService.verifyProof(oldKey, body.nonce, body.old_proof, `rotate:${newKey}`) ||
      !ControlPlaneKeyService.verifyProof(newKey, body.nonce, body.new_proof, `rotate:${oldKey}`)
    ) {
      throw new RotationError(401, 'invalid_proof', 'invalid proof of possession');
    }
    const taken = await client.query(
      `SELECT 1 FROM nodes WHERE public_key = ANY($1::text[])
       UNION ALL SELECT 1 FROM node_key_history WHERE public_key_hex = $2
       UNION ALL SELECT 1 FROM revoked_keys WHERE public_key_hex = $2
       UNION ALL SELECT 1 FROM removed_node_keys WHERE public_key_hex = $2
       UNION ALL SELECT 1 FROM app_key_bans WHERE installation_public_key = $2`,
      [publicKeyForms(newKey), newKey]
    );
    if (taken.rowCount > 0) throw new RotationError(409, 'key_in_use', 'the new key was used before');

    await client.query(
      `UPDATE nodes SET public_key = $2, key_rotated_at = NOW(), key_rotation_requested_at = NULL, updated_at = NOW()
        WHERE id = $1`,
      [node.id, newKey]
    );
    // It has shown that it has both keys, so what was confirmed for it stays (ADR 0088).
    await client.query('UPDATE own_devices SET public_key_hex = $2 WHERE node_id = $1 AND public_key_hex = $3', [
      node.id,
      newKey.toLowerCase(),
      oldKey.toLowerCase()
    ]);
    await client.query('INSERT INTO node_key_history (public_key_hex, node_id) VALUES ($1, $2)', [oldKey, node.id]);
    // Peers drop the old key when they hear of it, also those that fetch no new netmap.
    const told = await RevocationEngine.whoKnows(node.id, client);
    await client.query(
      `INSERT INTO revoked_keys (public_key_hex, node_id, reason, expires_at, organization_id, known_to)
       VALUES ($1, $2, 'key_rotated', NOW() + make_interval(hours => $3), $4, $5)
       ON CONFLICT (public_key_hex) DO UPDATE SET reason = 'key_rotated', revoked_at = NOW(),
         expires_at = GREATEST(revoked_keys.expires_at, EXCLUDED.expires_at),${RevocationEngine.TOLD_BEFORE_TOO}`,
      [oldKey, node.id, RevocationEngine.RETENTION_HOURS, told.organization_id, told.known_to]
    );
    // Whoever copied the old identity may hold its credential too. The node registers again with the new key.
    await NodeCredentialService.revokeNodeCredentials(node.id, client);
    await AclEngine.bumpEpoch('acl', client);
    afterCommit.push(() =>
      logAuditEvent({
        eventType: 'NODE_KEY_ROTATED',
        organizationId: row.organization_id || 'org-default',
        severity: 'info',
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} replaced its key; the old one is refused from now on`,
        ipAddress: ip,
        metadata: { old_public_key: oldKey, new_public_key: newKey }
      })
    );
    afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(node.id));
    return { rotated: true, node_id: node.id };
  });
}

/** An administrator asks for a new key; the node hears it at its next heartbeat. */
async function request(node, actor, ip, { signAgain = false } = {}) {
  const why = obstacle(node);
  if (why) throw why;
  if (!signAgain && (await SignedDeviceList.inUse(node.organization_id || 'org-default'))) {
    throw new RotationError(
      409,
      'signed_list_in_use',
      'The devices are on a list signed by the owner: with a new key this one is refused until the owner signs a new list. Send sign_again: true to go on'
    );
  }
  const { rows } = await getPgPool().query(
    'UPDATE nodes SET key_rotation_requested_at = NOW() WHERE id = $1 RETURNING *',
    [node.id]
  );
  if (!rows[0]) throw new RotationError(404, 'node_not_found', 'Node not found');
  logAuditEvent({
    eventType: 'NODE_KEY_ROTATION_REQUESTED',
    organizationId: node.organization_id || 'org-default',
    severity: 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: node.id,
    targetType: 'node',
    message: `A new key was asked of ${node.id}`,
    ipAddress: ip
  });
  return rows[0];
}

module.exports = { CAPABILITY, RotationError, supports, obstacle, due, wanted, retiredFrom, rotate, request };
