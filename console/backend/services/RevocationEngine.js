/**
 * Key revocation, delivered to the data plane.
 *
 * Revoking a peering agreement used to set a database row to 'revoked' and broadcast
 * an event to the console. Nothing reached a node: an established tunnel survived it
 * and the withdrawn device stayed reachable, which is the difference between a
 * revocation and a note that one was intended.
 *
 * A revocation goes to every node that could have had the key, for a retention window
 * rather than being tracked per node. Applying one twice is harmless, so a stateless
 * window is idempotent and survives a node being offline — where a per-node cursor would
 * have to be stored, replicated, and reconciled after a control plane failover. Past the
 * window a node has re-synced its ACL policy, and a revoked peer is no longer in it.
 *
 * Only devices of one organisation are ever peers (NetmapService), so no other one is told.
 * Of a device in a hidden group (ADR 0098) only those are told that it could have met.
 */

const { getDatabase, isPostgres, getPgPool } = require('../db/index');
const { normalisePublicKeyHex } = require('../utils/crypto');
const { bumpEpoch } = require('./AclEngine');
const NodeCredentialService = require('./NodeCredentialService');
const { compartmentOf, hiddenNode } = require('./HiddenGroups');
const logger = require('../utils/logger');

// Long enough to cover a node that was off overnight, short enough that the list
// delivered on every heartbeat stays small.
const RETENTION_HOURS = Number(process.env.SOVEREIGN_REVOCATION_RETENTION_HOURS || 24);

async function query(pgSql, pgParams, sqliteSql, sqliteParams, client = null) {
  if (isPostgres()) {
    return (await (client || getPgPool()).query(pgSql, pgParams)).rows;
  }

  const db = getDatabase();
  const statement = db.prepare(sqliteSql);
  if (/^\s*select/i.test(sqliteSql)) return statement.all(...sqliteParams);
  statement.run(...sqliteParams);
  return [];
}

/** What a device knew a moment ago, as SQL (migration 165): a list of groups, exits and the two words. */
const lately = (node) =>
  `(SELECT k.knew FROM knew_before k WHERE k.node_id = ${node}.id AND k.until > NOW() - make_interval(secs => $2))`;

/**
 * Who may hold the key of a device as a peer: `organization_id`, and in `known_to` the ids of the nodes when it is in a
 * hidden group, or null for the whole organisation. It has to be asked while the device and its group are there.
 *
 * For a hidden one these are its own group and those linked with it, whatever the link says now, and what carries traffic
 * past the borders of groups: every gateway, and the two ends of an exit. A gateway itself is a peer of whatever its
 * devices reach, so everybody hears of its key. What was so until a moment ago counts as well, on both sides: a tunnel may
 * outlast the change. A name too many does no harm here, one too few leaves a tunnel up.
 */
async function whoKnows(nodeId, client = null) {
  if (!isPostgres()) return { organization_id: null, known_to: null };
  const { rows } = await (client || getPgPool()).query(
    `WITH it AS (
       SELECT d.id, COALESCE(d.organization_id, 'org-default') AS org, d.exit_node_id,
              d.profile_gateway_endpoint IS NULL AND ${hiddenNode('d')} AND 'all' NOT IN ${lately('d')} AS secret,
              ARRAY(SELECT ${compartmentOf('d')} UNION ${lately('d')}) AS own
         FROM nodes d WHERE d.id = $1
     ), met AS (
       SELECT it.own || ARRAY(
                SELECT unnest(ARRAY[p.src_compartment_id, p.dst_compartment_id]) FROM compartment_peerings p
                 WHERE p.src_compartment_id = ANY(it.own) OR p.dst_compartment_id = ANY(it.own)) AS ids FROM it
     )
     SELECT it.org AS organization_id, CASE WHEN it.secret THEN ARRAY(
              SELECT n.id::text FROM nodes n, met
               WHERE COALESCE(n.organization_id, 'org-default') = it.org
                 AND (${compartmentOf('n')} = ANY(met.ids) OR n.id = ANY(met.ids) OR n.id = it.exit_node_id
                   OR n.exit_node_id = it.id OR n.profile_gateway_endpoint IS NOT NULL
                   OR EXISTS (SELECT 1 FROM ${lately('n')} l WHERE l.knew IN (it.id, 'gateway') OR l.knew = ANY(met.ids)))
               ORDER BY 1) END AS known_to
       FROM it`,
    [nodeId, RETENTION_HOURS * 3600]
  );
  return rows[0] || { organization_id: null, known_to: null };
}

/** SQL of a key that is revoked once more: whoever was to be told still is, unless that time is over. */
const TOLD_BEFORE_TOO = `
         organization_id = CASE WHEN revoked_keys.expires_at <= NOW() OR revoked_keys.organization_id = EXCLUDED.organization_id
                                THEN EXCLUDED.organization_id END,
         known_to = CASE WHEN revoked_keys.expires_at <= NOW() THEN EXCLUDED.known_to
                         WHEN revoked_keys.known_to IS NOT NULL AND EXCLUDED.known_to IS NOT NULL
                         THEN revoked_keys.known_to || EXCLUDED.known_to END`;

/**
 * Revoke a node's key.
 *
 * Bumps the ACL epoch as well: a revoked peer must disappear from every other node's
 * compiled policy, and that only happens if they re-sync. `everybody` tells the nodes of
 * all organisations, for a device that was shared with another one.
 */
async function revokeNodeKeys(nodeIds, { reason = 'manual', actorId = null, client = null, everybody = false } = {}) {
  const ids = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).filter(Boolean);
  if (ids.length === 0) return [];

  const placeholdersPg = ids.map((_, i) => `$${i + 1}`).join(', ');
  const placeholdersLite = ids.map(() => '?').join(', ');

  const rows = await query(
    `SELECT id, public_key FROM nodes WHERE id IN (${placeholdersPg})`,
    ids,
    `SELECT id, public_key FROM nodes WHERE id IN (${placeholdersLite})`,
    ids,
    client
  );

  for (const id of ids) {
    await NodeCredentialService.revokeNodeCredentials(id, client || getPgPool());
  }

  const expiresAt = new Date(Date.now() + RETENTION_HOURS * 3600_000).toISOString();
  const revoked = [];
  // What the column holds. A longer reason is a person's own words, and must not be what stops a revocation.
  const stored = String(reason).slice(0, 64);

  for (const row of rows) {
    const keyHex = normalisePublicKeyHex(row.public_key);
    if (!keyHex) {
      // A node with an unusable key cannot be addressed by a revocation either.
      logger.warn(`Cannot revoke ${row.id}: its stored public key is not a usable Curve25519 key.`);
      continue;
    }

    const told = everybody ? {} : await whoKnows(row.id, client);
    await query(
      `INSERT INTO revoked_keys (public_key_hex, node_id, reason, revoked_by, expires_at, organization_id, known_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (public_key_hex) DO UPDATE SET
         reason = CASE
           WHEN EXCLUDED.reason LIKE 'quarantine:%' AND revoked_keys.reason NOT LIKE 'quarantine:%'
             THEN revoked_keys.reason
           ELSE EXCLUDED.reason
         END,
         revoked_by = EXCLUDED.revoked_by,
         revoked_at = NOW(),
         expires_at = GREATEST(revoked_keys.expires_at, EXCLUDED.expires_at),${TOLD_BEFORE_TOO}`,
      [keyHex, row.id, stored, actorId, expiresAt, told.organization_id, told.known_to],
      `INSERT INTO revoked_keys (public_key_hex, node_id, reason, revoked_by, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (public_key_hex) DO UPDATE SET
         reason = CASE
           WHEN excluded.reason LIKE 'quarantine:%' AND revoked_keys.reason NOT LIKE 'quarantine:%'
             THEN revoked_keys.reason
           ELSE excluded.reason
         END,
         revoked_by = excluded.revoked_by,
         revoked_at = CURRENT_TIMESTAMP,
         expires_at = excluded.expires_at`,
      [keyHex, row.id, stored, actorId, expiresAt],
      client
    );

    revoked.push(keyHex);
  }

  if (revoked.length > 0) {
    // Without this the peer stays in every other node's compiled policy until
    // something else happens to change it.
    if (client) {
      // A shred rolls back the revocations and the version nodes observe together.
      await bumpEpoch('acl', client);
    } else {
      await bumpEpoch('acl');
      logger.info(`Revoked ${revoked.length} key(s), reason: ${reason}.`);
    }
  }

  return revoked;
}

/** When the device with this key was removed, or null. Unlike a revocation it is remembered for good. */
async function removedAt(publicKeyHex, client) {
  const { rows } = await client.query('SELECT removed_at FROM removed_node_keys WHERE public_key_hex = $1', [
    normalisePublicKeyHex(publicKeyHex)
  ]);
  return rows[0]?.removed_at ?? null;
}

/** True when this public key has an active revocation. */
async function isRevoked(publicKeyHex, client = null) {
  const keyHex = normalisePublicKeyHex(publicKeyHex);
  if (!keyHex) return false;
  const rows = await query(
    'SELECT 1 FROM revoked_keys WHERE public_key_hex = $1 AND expires_at > NOW()',
    [keyHex],
    "SELECT 1 FROM revoked_keys WHERE public_key_hex = ? AND expires_at > datetime('now')",
    [keyHex],
    client
  );
  return rows.length > 0;
}

/**
 * Withdraw the revocation a quarantine wrote for this node, so it can register again.
 *
 * Only a quarantine's own entry goes: a key revoked for any other reason stays revoked
 * when a quarantine on the same node is lifted.
 */
async function liftQuarantineRevocation(nodeId) {
  const rows = await query(
    "SELECT public_key_hex FROM revoked_keys WHERE node_id = $1 AND reason LIKE 'quarantine:%'",
    [nodeId],
    "SELECT public_key_hex FROM revoked_keys WHERE node_id = ? AND reason LIKE 'quarantine:%'",
    [nodeId]
  );
  if (rows.length === 0) return [];

  await query(
    "DELETE FROM revoked_keys WHERE node_id = $1 AND reason LIKE 'quarantine:%'",
    [nodeId],
    "DELETE FROM revoked_keys WHERE node_id = ? AND reason LIKE 'quarantine:%'",
    [nodeId]
  );
  await bumpEpoch('acl');
  logger.info(`Lifted the quarantine revocation of ${rows.length} key(s) for ${nodeId}.`);
  return rows.map((r) => r.public_key_hex);
}

/** Revoke every node belonging to a user. Used when a user is destroyed. */
async function revokeUserNodes(userId, { reason = 'user_destroyed', actorId = null, client = null } = {}) {
  const rows = await query(
    'SELECT id FROM nodes WHERE user_id = $1',
    [userId],
    'SELECT id FROM nodes WHERE user_id = ?',
    [userId],
    client
  );

  return revokeNodeKeys(
    rows.map((r) => r.id),
    { reason, actorId, client }
  );
}

/** The keys that `node` must stop talking to: those it could have had. Without a node, every revoked key. */
async function activeRevocations(node = null) {
  const rows = await query(
    `SELECT public_key_hex FROM revoked_keys
      WHERE expires_at > NOW() AND ($1::text IS NULL OR organization_id IS NULL
            OR (organization_id = $2 AND (known_to IS NULL OR $1 = ANY(known_to))))
      ORDER BY revoked_at DESC`,
    [node && node.id, node && (node.organization_id || 'org-default')],
    "SELECT public_key_hex FROM revoked_keys WHERE expires_at > datetime('now') ORDER BY revoked_at DESC",
    []
  );

  return rows.map((r) => r.public_key_hex);
}

/** Drops entries past the retention window. A removed device stays known by its key (migration 100). */
async function purgeExpired() {
  await query(
    'DELETE FROM revoked_keys WHERE expires_at <= NOW()',
    [],
    "DELETE FROM revoked_keys WHERE expires_at <= datetime('now')",
    []
  );
}

module.exports = {
  RETENTION_HOURS,
  TOLD_BEFORE_TOO,
  whoKnows,
  revokeNodeKeys,
  revokeUserNodes,
  activeRevocations,
  isRevoked,
  removedAt,
  liftQuarantineRevocation,
  purgeExpired
};
