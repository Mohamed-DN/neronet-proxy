/**
 * Pre-Auth Key Management Service.
 *
 * Implements ADR 0017 (Node Identity v2):
 * - Ephemeral & reusable pre-authenticated enrolment tokens
 * - Secure hashing (plaintext secret shown once upon creation)
 * - Single-use enforcement, expiration checks, and role boundaries
 * - Bootstrap key support for zero-touch staging fleet deployment
 */

const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const logger = require('../utils/logger');

const SECRET_PREFIX = 'nnk1_';

function hashSecret(secret) {
  return crypto
    .createHash('sha256')
    .update(String(secret || '').trim())
    .digest('hex');
}

/**
 * Creates a new pre-auth key.
 */
async function createPreAuthKey({
  ownerId,
  organizationId = null,
  allowedRole = null,
  isReusable = false,
  maxUses = null,
  expiresInHours = 24,
  boundPublicKey = null,
  preApproved = false,
  deviceName = null,
  client = null
}) {
  if (!ownerId) {
    throw new Error('ownerId is required to create a pre-auth key');
  }

  const rawRandom = crypto.randomBytes(32).toString('hex');
  const secret = `${SECRET_PREFIX}${rawRandom}`;
  const keyHash = hashSecret(secret);
  const keyPrefix = secret.slice(0, 10);
  const keyId = `pak_${crypto.randomBytes(16).toString('hex')}`;

  const expiresAt = expiresInHours ? new Date(Date.now() + expiresInHours * 3600 * 1000) : null;
  const effectiveMaxUses = isReusable ? (maxUses ? Number(maxUses) : null) : 1;
  const orgId = organizationId || 'org-default';

  // An app's grant names the one key it may enrol; ordinary keys leave this null.
  const bound = boundPublicKey ? String(boundPublicKey).toLowerCase() : null;
  const inserted = await (client || getPgPool()).query(
    `INSERT INTO preauth_keys
       (id, key_hash, key_prefix, owner_id, organization_id, allowed_role, is_reusable, used_count, max_uses, expires_at, created_at, bound_public_key, device_name, pre_approved)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, NOW(), $10, $11, $12) RETURNING organization_id`,
    [
      keyId,
      keyHash,
      keyPrefix,
      ownerId,
      orgId,
      allowedRole || null,
      Boolean(isReusable),
      effectiveMaxUses,
      expiresAt,
      bound,
      deviceName,
      preApproved === true
    ]
  );

  return {
    id: keyId,
    secret,
    key_prefix: keyPrefix,
    owner_id: ownerId,
    organization_id: inserted.rows[0].organization_id,
    allowed_role: allowedRole || null,
    is_reusable: Boolean(isReusable),
    max_uses: effectiveMaxUses,
    pre_approved: preApproved === true,
    device_name: deviceName,
    expires_at: expiresAt ? expiresAt.toISOString() : null
  };
}

/**
 * Validates and atomically increments/consumes a pre-auth key.
 */
async function validateAndConsumePreAuthKey(
  secret,
  requestedRole = null,
  targetOwnerId = null,
  transactionClient = null,
  presentedPublicKey = null
) {
  if (!secret || typeof secret !== 'string') {
    return { ok: false, status: 401, error: 'pre-auth key is required' };
  }

  const keyHash = hashSecret(secret);
  const pool = getPgPool();

  const client = transactionClient || (await pool.connect());
  try {
    if (!transactionClient) await client.query('BEGIN');

    const res = await client.query('SELECT * FROM preauth_keys WHERE key_hash = $1 FOR UPDATE', [keyHash]);
    if (res.rows.length === 0) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 401, error: 'invalid pre-auth key' };
    }

    const key = res.rows[0];

    if (key.revoked_at) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 401, error: 'pre-auth key has been revoked', spent: true };
    }

    if (key.expires_at && new Date(key.expires_at) < new Date()) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 401, error: 'pre-auth key has expired', spent: true };
    }

    if (!key.is_reusable && key.used_count >= (key.max_uses || 1)) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 401, error: 'single-use pre-auth key has already been consumed', spent: true };
    }

    if (key.is_reusable && key.max_uses != null && key.used_count >= key.max_uses) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 401, error: 'pre-auth key has reached its maximum number of uses', spent: true };
    }

    if (key.allowed_role && requestedRole && key.allowed_role !== requestedRole) {
      if (!transactionClient) await client.query('ROLLBACK');
      return {
        ok: false,
        status: 403,
        error: `pre-auth key restricts enrolment to role '${key.allowed_role}', cannot enrol as '${requestedRole}'`
      };
    }

    if (key.bound_public_key && key.bound_public_key !== String(presentedPublicKey || '').toLowerCase()) {
      if (!transactionClient) await client.query('ROLLBACK');
      return { ok: false, status: 403, error: 'pre-auth key was issued for a different key' };
    }

    if (targetOwnerId && key.owner_id !== targetOwnerId) {
      if (!transactionClient) await client.query('ROLLBACK');
      return {
        ok: false,
        status: 403,
        error: 'pre-auth key owner does not match existing node owner',
        // The device passed to someone else since: like a spent key, this one gives it nothing.
        spent: true
      };
    }

    // Increment used count
    await client.query('UPDATE preauth_keys SET used_count = used_count + 1 WHERE id = $1', [key.id]);
    if (!transactionClient) await client.query('COMMIT');

    return { ok: true, key };
  } catch (err) {
    // The caller owns a borrowed transaction, including rollback after SQL errors.
    if (transactionClient) throw err;
    await client.query('ROLLBACK').catch(() => {});
    logger.error(`Error validating pre-auth key: ${err.message}`);
    return { ok: false, status: 500, error: 'internal database error during key validation' };
  } finally {
    if (!transactionClient) client.release();
  }
}

/**
 * Lists pre-auth keys scoped by user / organization / super-admin.
 */
async function listPreAuthKeys(userId, isSuperAdmin = false, orgId = null) {
  const pool = getPgPool();
  let queryText = `
    SELECT id, key_prefix, owner_id, organization_id, allowed_role, is_reusable, used_count, max_uses, device_name, pre_approved, expires_at, revoked_at, created_at
    FROM preauth_keys
  `;
  const params = [];

  if (!isSuperAdmin) {
    if (orgId) {
      queryText += ' WHERE organization_id = $1';
      params.push(orgId);
    } else {
      queryText += ' WHERE owner_id = $1';
      params.push(userId);
    }
  }
  queryText += ' ORDER BY created_at DESC';

  const res = await pool.query(queryText, params);
  return res.rows;
}

/**
 * Revokes a pre-auth key.
 */
async function revokePreAuthKey(
  keyId,
  userId,
  isSuperAdmin = false,
  orgId = null,
  { returnAuditContext = false } = {}
) {
  const pool = getPgPool();
  let queryText = 'UPDATE preauth_keys SET revoked_at = NOW() WHERE id = $1';
  const params = [keyId];

  if (!isSuperAdmin) {
    if (orgId) {
      queryText += ' AND organization_id = $2';
      params.push(orgId);
    } else {
      queryText += ' AND owner_id = $2';
      params.push(userId);
    }
  }

  const res = await pool.query(queryText + ' RETURNING id, organization_id', params);
  return returnAuditContext ? res.rows[0] || null : res.rowCount > 0;
}

/**
 * The enrolment key an operator writes into the server's own configuration. There is one, and the
 * configuration decides: a new value replaces the old one, and retireBootstrapKey ends it when the
 * setting is gone. An administrator who revoked it in the console is not overruled by a restart.
 */
async function ensureBootstrapKey(bootstrapSecret, adminUserId) {
  if (!bootstrapSecret || !adminUserId) {
    return;
  }
  const secret = String(bootstrapSecret).trim();
  const keyHash = hashSecret(secret);
  const keyPrefix = secret.slice(0, 10);
  const keyId = 'pak_bootstrap_admin';

  const pool = getPgPool();
  try {
    // The operator wrote this key into the server's own configuration: devices that use it are approved by that,
    // also when the key was stored by a version that knew no approval.
    await pool.query(
      `INSERT INTO preauth_keys AS k
         (id, key_hash, key_prefix, owner_id, allowed_role, is_reusable, used_count, max_uses, expires_at, created_at, pre_approved)
       VALUES ($1, $2, $3, $4, NULL, TRUE, 0, NULL, NULL, NOW(), TRUE)
       ON CONFLICT (id) DO UPDATE SET
         pre_approved = TRUE,
         owner_id = EXCLUDED.owner_id,
         expires_at = NULL,
         created_at = CASE WHEN k.key_hash = EXCLUDED.key_hash THEN k.created_at ELSE NOW() END,
         used_count = CASE WHEN k.key_hash = EXCLUDED.key_hash THEN k.used_count ELSE 0 END,
         revoked_at = CASE WHEN k.key_hash = EXCLUDED.key_hash THEN k.revoked_at ELSE NULL END,
         key_prefix = EXCLUDED.key_prefix,
         key_hash = EXCLUDED.key_hash`,
      [keyId, keyHash, keyPrefix, adminUserId]
    );
    const fingerprint = crypto.createHash('sha256').update(keyHash).digest('hex').slice(0, 16);
    logger.info(`Bootstrap pre-auth key active (fingerprint: ${fingerprint})`);
  } catch (err) {
    logger.warn(`Failed to seed bootstrap pre-auth key: ${err.message}`);
  }
}

/** The setting is gone from the configuration, so the key it named stops working. */
async function retireBootstrapKey() {
  const ended = await getPgPool().query(
    "UPDATE preauth_keys SET expires_at = NOW() - INTERVAL '1 second' WHERE id = 'pak_bootstrap_admin' AND expires_at IS NULL"
  );
  if (ended.rowCount > 0) logger.info('Bootstrap pre-auth key ended: it is no longer in the configuration');
}

module.exports = {
  retireBootstrapKey,
  hashSecret,
  createPreAuthKey,
  validateAndConsumePreAuthKey,
  listPreAuthKeys,
  revokePreAuthKey,
  ensureBootstrapKey
};
