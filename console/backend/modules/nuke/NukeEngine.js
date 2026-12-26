const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const http = require('http');
const https = require('https');
const { v4: uuidv4 } = require('uuid');
const { isPostgres, getPgPool, getDatabase } = require('../../db/index');
const { blacklistToken, publishTopologyEvent, clearValkey } = require('../../db/valkey');
const { recordAuditEvent, forwardAuditEvent } = require('../../utils/audit');
const { invalidateCanary } = require('../../services/CanaryService');
const { bumpNetmap } = require('../../services/AclEngine');
const logger = require('../../utils/logger');
const { ERASED, ERASED_LAST } = require('./platformTables');

// In-memory state store for fallback and rapid O(1) checks
const inMemoryDms = new Map(); // key: `${userId}:${switchTier}` -> dmsRecord

// Held while the switch of the platform is set, and while it erases everything.
const PLATFORM_SWITCH_LOCK_ID = 1_060_001;
const DAY = 86_400;
/** How long the erasure waits for whoever is using a table, each of four times. */
const TRUNCATE_WAITS = '5s';
// This version has begun to erase everything and is not done. An earlier one leaves no such mark, or one from before the
// deadline: that stands still and may be set again.
const ERASING = "(d.status = 'triggered' AND COALESCE(d.erase_started_at > d.next_deadline_at, FALSE))";
// The round gives back the time in which nobody could check in, then asks who is due. A clock that steps ahead in between is
// seen here: only a switch that was looked at just now is due.
const FRESH = "d.updated_at BETWEEN NOW() - INTERVAL '5 minutes' AND NOW() + INTERVAL '5 minutes'";
const CHECK_IN =
  "UPDATE dead_man_switch SET last_heartbeat_at = NOW(), next_deadline_at = NOW() + heartbeat_interval_seconds * INTERVAL '1 second'";
const SECONDS_LEFT = 'GREATEST(0, FLOOR(EXTRACT(EPOCH FROM next_deadline_at - NOW())))::float8 AS seconds_remaining';

function refusal(status, message) {
  return Object.assign(new Error(message), { status });
}

/** The passphrase and the seconds between two check-ins, as they may be stored. */
function checkSwitchSettings({ passphrase, heartbeat_interval_seconds: seconds }, { min, max }) {
  if (typeof passphrase !== 'string' || passphrase.trim() === '' || seconds === undefined) {
    throw refusal(400, 'Missing passphrase or heartbeat_interval_seconds');
  }
  const interval = Number(seconds);
  if (!(interval > 0)) throw refusal(400, 'heartbeat_interval_seconds must be positive');
  if (!Number.isInteger(interval) || interval < min || interval > max) {
    throw refusal(400, `heartbeat_interval_seconds must be a whole number from ${min} to ${max}`);
  }
  return interval;
}

/**
 * Ensures dead_man_switch table and users.scheduled_deletion_at column exist.
 */
async function ensureTables(dbOrPool) {
  try {
    if (isPostgres()) {
      const pool = dbOrPool || getPgPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS dead_man_switch (
            id VARCHAR(64) PRIMARY KEY,
            user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            switch_tier VARCHAR(32) NOT NULL CHECK (switch_tier IN ('personal_user', 'owner_global')),
            passphrase_hash VARCHAR(255) NOT NULL,
            heartbeat_interval_seconds BIGINT NOT NULL,
            last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            next_deadline_at TIMESTAMPTZ NOT NULL,
            webhook_url VARCHAR(512),
            steganography_mode VARCHAR(32) DEFAULT 'shadow_password' CHECK (steganography_mode IN ('reverse_password', 'split_reverse', 'shadow_password', 'hardware_key', 'mobile_otp')),
            steganography_secret VARCHAR(255),
            status VARCHAR(32) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'triggered', 'deactivated')),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT uq_user_switch_tier UNIQUE(user_id, switch_tier)
        );
        CREATE INDEX IF NOT EXISTS idx_dms_deadline ON dead_man_switch(next_deadline_at, status);
      `);

      // Ensure scheduled_deletion_at column on users table
      await pool.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name='users' AND column_name='scheduled_deletion_at'
          ) THEN
            ALTER TABLE users ADD COLUMN scheduled_deletion_at TIMESTAMPTZ;
          END IF;
        END $$;
      `);
    } else {
      const db = dbOrPool || getDatabase();
      db.exec(`
        CREATE TABLE IF NOT EXISTS dead_man_switch (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            switch_tier TEXT NOT NULL CHECK (switch_tier IN ('personal_user', 'owner_global')),
            passphrase_hash TEXT NOT NULL,
            heartbeat_interval_seconds INTEGER NOT NULL,
            last_heartbeat_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            next_deadline_at DATETIME NOT NULL,
            webhook_url TEXT,
            steganography_mode TEXT DEFAULT 'shadow_password' CHECK (steganography_mode IN ('reverse_password', 'split_reverse', 'shadow_password', 'hardware_key', 'mobile_otp')),
            steganography_secret TEXT,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'triggered', 'deactivated')),
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, switch_tier)
        );
        CREATE INDEX IF NOT EXISTS idx_dms_deadline ON dead_man_switch(next_deadline_at, status);
      `);

      // Ensure scheduled_deletion_at in SQLite users table
      const userCols = db.pragma('table_info(users)').map((c) => c.name);
      if (!userCols.includes('scheduled_deletion_at')) {
        db.exec('ALTER TABLE users ADD COLUMN scheduled_deletion_at DATETIME;');
      }
    }
  } catch (err) {
    logger.warn(`NukeEngine ensureTables notice: ${err.message}`);
  }
}

/**
 * Sends a single webhook ping (fire-and-forget with short timeout).
 */
function sendWebhookPing(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) {
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === 'https:';
      const client = isHttps ? https : http;

      const payload = JSON.stringify({
        alert: 'NERONET_WARRANT_CANARY_DEAD_MAN_TRIGGERED',
        timestamp: new Date().toISOString()
      });

      const req = client.request(
        parsedUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
          },
          timeout: 2000
        },
        (res) => {
          resolve(res.statusCode >= 200 && res.statusCode < 300);
        }
      );

      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });

      req.write(payload);
      req.end();
    } catch (e) {
      resolve(false);
    }
  });
}

// -----------------------------------------------------------------------------
// TIER 1: User Account Self-Destruct
// -----------------------------------------------------------------------------

/**
 * Executes immediate, irreversible destruction of a single user account and all owned assets. stillDue comes with a
 * timer, see AccountRemoval.deleteAccount.
 */
async function executeInstantUserDestruction(userId, token = null, actorUsername = 'user', stillDue) {
  await ensureTables();

  if (isPostgres()) {
    // The keys of the devices are revoked in the transaction that deletes the account: every peer would keep routing
    // to them otherwise. If anything fails nothing is deleted, and the timers try again on their next tick. The rules
    // of a deletion by an administrator hold here too: somebody must be left to run the platform, and an organisation
    // other people use.
    try {
      const done = await require('../../services/AccountRemoval').deleteAccount(
        userId,
        { id: userId, username: actorUsername },
        {
          stillDue,
          reason: 'user_destroyed',
          event: {
            eventType: 'NUKE_USER_INSTANT',
            severity: 'critical',
            targetId: `user:${userId}`,
            message: `User account ${userId} cryptographically wiped and hard deleted.`
          }
        }
      );
      if (!done && stillDue) return { success: false, message: 'Taken back, or done already' };
    } catch (err) {
      logger.error(`Account destruction for ${userId} failed and was rolled back: ${err.message}`);
      throw err;
    }
    if (token) await blacklistToken(token, 86400);
  } else {
    const db = getDatabase();

    db.pragma('foreign_keys = OFF');
    try {
      // Overwrite node keys
      const randomNoiseKey = crypto.randomBytes(32).toString('base64');
      db.prepare(
        `
          UPDATE nodes
          SET preshared_key = ?, public_key = ?, endpoints = '[]', metadata = '{}'
          WHERE user_id = ?
        `
      ).run(randomNoiseKey, `dead-${crypto.randomBytes(16).toString('hex')}`, userId);

      // Overwrite user
      const randomHash = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);
      db.prepare(
        `
          UPDATE users
          SET password_hash = ?, email = ?, bypass_apps = '[]'
          WHERE id = ?
        `
      ).run(randomHash, `deleted_${crypto.randomBytes(8).toString('hex')}@wiped.local`, userId);

      // Hard delete cascading
      db.prepare('DELETE FROM dead_man_switch WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM app_share_links WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM nerodrop_sessions WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM app_bundles WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM cloud_pcs WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM nodes WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }

  // The revocation bumped the netmap before the rows went; bump again so no peer
  // keeps a netmap that still lists the deleted devices.
  await bumpNetmap();

  // Clear in-memory caches
  inMemoryDms.delete(`${userId}:personal_user`);

  // Broadcast topology event
  publishTopologyEvent({
    event_type: 'USER_WIPED',
    payload: { user_id: userId }
  });

  return {
    success: true,
    message: 'User account cryptographically wiped'
  };
}

/**
 * Schedules account destruction for a future date.
 */
async function scheduleUserDestruction(userId, scheduledDeletionAt) {
  await ensureTables();

  if (!scheduledDeletionAt || scheduledDeletionAt === 'PAST_DATE') {
    throw new Error('Invalid scheduled_deletion_at timestamp');
  }

  const schedDate = new Date(scheduledDeletionAt);
  if (isNaN(schedDate.getTime()) || schedDate.getTime() <= Date.now()) {
    throw new Error('Invalid scheduled_deletion_at timestamp');
  }

  const isoString = schedDate.toISOString();

  if (isPostgres()) {
    const pool = getPgPool();
    const { rowCount } = await pool.query('UPDATE users SET scheduled_deletion_at = $1 WHERE id = $2', [
      isoString,
      userId
    ]);
    if (rowCount === 0) throw refusal(409, 'The account no longer exists');
  } else {
    const db = getDatabase();
    db.prepare('UPDATE users SET scheduled_deletion_at = ? WHERE id = ?').run(isoString, userId);
  }

  return {
    active: true,
    scheduled_deletion_at: isoString,
    persistent_red_button_state: 'ACTIVE_COUNTDOWN'
  };
}

/**
 * Cancels a scheduled account destruction.
 */
async function cancelScheduledUserDestruction(userId) {
  await ensureTables();

  if (isPostgres()) {
    const pool = getPgPool();
    const { rowCount } = await pool.query('UPDATE users SET scheduled_deletion_at = NULL WHERE id = $1', [userId]);
    if (rowCount === 0) throw refusal(409, 'The account no longer exists');
  } else {
    const db = getDatabase();
    db.prepare('UPDATE users SET scheduled_deletion_at = NULL WHERE id = ?').run(userId);
  }

  return {
    success: true,
    active: false,
    message: 'Scheduled destruction cancelled'
  };
}

/**
 * Gets user self-destruct status.
 */
async function getUserNukeStatus(userId) {
  await ensureTables();

  let schedAt = null;
  if (isPostgres()) {
    const pool = getPgPool();
    const res = await pool.query('SELECT scheduled_deletion_at FROM users WHERE id = $1', [userId]);
    schedAt = res.rows[0]?.scheduled_deletion_at || null;
  } else {
    const db = getDatabase();
    const row = db.prepare('SELECT scheduled_deletion_at FROM users WHERE id = ?').get(userId);
    schedAt = row?.scheduled_deletion_at || null;
  }

  const scheduledTime = schedAt;
  const isActive = Boolean(scheduledTime);

  return {
    user_id: userId,
    active: isActive,
    scheduled_deletion_at: scheduledTime,
    persistent_red_button_state: isActive ? 'ACTIVE_COUNTDOWN' : 'INACTIVE'
  };
}

// -----------------------------------------------------------------------------
// TIER 1b: Per-User Personal Dead Man's Switch (Silent / Invisible)
// -----------------------------------------------------------------------------

/**
 * Sets up or updates a user's personal silent Dead Man's Switch.
 */
async function setupPersonalDMS(userId, settings) {
  await ensureTables();

  const interval = checkSwitchSettings(settings, { min: 1, max: 3650 * DAY });
  const { passphrase, steganography_mode, steganography_secret } = settings;
  const mode = steganography_mode || 'reverse_password';
  const secret = steganography_secret || passphrase;
  const hash = await bcrypt.hash(passphrase, 10);

  // Every deadline is written and judged by the clock of the database.
  const { rows } = await getPgPool().query(
    `INSERT INTO dead_man_switch (
       id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds,
       last_heartbeat_at, next_deadline_at, steganography_mode, steganography_secret, status
     ) VALUES ($1, $2, 'personal_user', $3, $4::bigint, NOW(), NOW() + $4::bigint * INTERVAL '1 second', $5, $6, 'active')
     ON CONFLICT (user_id, switch_tier) DO UPDATE SET
       passphrase_hash = EXCLUDED.passphrase_hash,
       heartbeat_interval_seconds = EXCLUDED.heartbeat_interval_seconds,
       last_heartbeat_at = EXCLUDED.last_heartbeat_at,
       next_deadline_at = EXCLUDED.next_deadline_at,
       steganography_mode = EXCLUDED.steganography_mode,
       steganography_secret = EXCLUDED.steganography_secret,
       status = 'active',
       updated_at = NOW()
     RETURNING *`,
    [`dms-usr-${uuidv4().substring(0, 8)}`, userId, hash, interval, mode, secret]
  );
  inMemoryDms.set(`${userId}:personal_user`, { ...rows[0], original_passphrase: passphrase });

  return {
    success: true,
    message: "Personal Dead Man's Switch activated silently"
  };
}

/**
 * Constant-time comparison of two secrets. Both sides are hashed first so the
 * comparison takes the same time whatever their lengths, and an empty or missing
 * candidate never matches.
 */
function secretsEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * The armed switch of a person, or null. The database decides: this process may remember one that another process
 * changed, or that went when the account was locked.
 */
async function personalSwitch(userId) {
  const key = `${userId}:personal_user`;
  const remembered = inMemoryDms.get(key);
  const { rows } = await getPgPool().query(
    `SELECT *, ${SECONDS_LEFT} FROM dead_man_switch
      WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'active'`,
    [userId]
  );
  if (rows.length > 0 && remembered?.passphrase_hash === rows[0].passphrase_hash) return { ...remembered, ...rows[0] };
  inMemoryDms.delete(key);
  return rows[0] || null;
}

/**
 * Unlocks the personal Dead Man's Switch panel using steganographic credentials.
 */
async function unlockPersonalDMS(userId, stegoCredentials) {
  await ensureTables();

  const dms = await personalSwitch(userId);

  if (!dms) {
    const err = new Error('No Personal DMS configured');
    err.status = 404;
    throw err;
  }

  const mode = dms.steganography_mode || 'reverse_password';
  const authVal = String(stegoCredentials || '').trim();
  const original = dms.original_passphrase || dms.steganography_secret || '';

  // The values that open the switch in each mode. A mode can only widen this set by
  // transforming the secret the user stored (reversing it, for example); it can never
  // accept something the user did not choose. Earlier versions accepted any six digit
  // number in one mode, any string of ten characters or more in another, and fixed
  // strings written into this file, so a valid session alone was enough to open the
  // switch.
  const reverse = (value) => value.split('').reverse().join('');
  const accepted = [original, dms.steganography_secret];

  if (mode === 'reverse_password') {
    accepted.push(reverse(original));
  } else if (mode === 'split_reverse') {
    const mid = Math.floor(original.length / 2);
    const head = original.slice(0, mid);
    const tail = original.slice(mid);
    accepted.push(reverse(head) + tail, head + reverse(tail), reverse(head) + reverse(tail));
  }

  let valid = accepted.some((candidate) => secretsEqual(authVal, candidate));

  // shadow_password also honours the hash stored when the switch was set up.
  if (!valid && mode === 'shadow_password' && dms.passphrase_hash) {
    valid = bcrypt.compareSync(authVal, dms.passphrase_hash);
  }

  if (!valid) {
    const err = new Error('Steganographic verification failed');
    err.status = 401;
    throw err;
  }

  return {
    unlocked: true,
    heartbeat_interval_seconds: Number(dms.heartbeat_interval_seconds),
    seconds_remaining: dms.seconds_remaining,
    last_heartbeat_at: dms.last_heartbeat_at,
    next_deadline_at: dms.next_deadline_at
  };
}

/**
 * Resets the countdown timer for the personal Dead Man's Switch.
 */
async function heartbeatPersonalDMS(userId) {
  await ensureTables();

  if (!(await personalSwitch(userId))) throw refusal(404, 'No Personal DMS configured');

  // A check-in that did not reach the database is not a check-in. This used to
  // swallow the error, answer success, and update the in-memory copy, so the user was
  // told the countdown had been reset while the stored deadline -- the one the sweep
  // reads -- kept running out.
  const { rows } = await getPgPool().query(
    `${CHECK_IN} WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'active' RETURNING last_heartbeat_at`,
    [userId]
  );
  if (rows.length === 0) {
    inMemoryDms.delete(`${userId}:personal_user`);
    throw refusal(409, 'The personal switch is no longer active');
  }

  return {
    success: true,
    last_heartbeat_at: rows[0].last_heartbeat_at.getTime() / 1000
  };
}

/**
 * Gets Personal DMS status for a given user.
 */
async function getPersonalDMSStatus(userId) {
  await ensureTables();

  const dms = await personalSwitch(userId);

  if (!dms) {
    // Earlier versions left the mark `triggered` when a deletion broke off. It ran out and deleted nothing: said here,
    // and never set going again by itself.
    const { rowCount } = await getPgPool().query(
      "SELECT 1 FROM dead_man_switch WHERE user_id = $1 AND switch_tier = 'personal_user' AND status = 'triggered'",
      [userId]
    );
    return {
      configured: false,
      status: 'inactive',
      ran_out_without_effect: rowCount > 0
    };
  }

  return {
    configured: true,
    status: 'active',
    steganography_mode: dms.steganography_mode || 'reverse_password',
    heartbeat_interval_seconds: Number(dms.heartbeat_interval_seconds),
    last_heartbeat_at: dms.last_heartbeat_at,
    next_deadline_at: dms.next_deadline_at,
    seconds_remaining: dms.seconds_remaining
  };
}

// -----------------------------------------------------------------------------
// TIER 2: Network Owner Dead Man's Switch (Global Wipe)
// -----------------------------------------------------------------------------

/**
 * Runs work(client) in a transaction that nobody else who sets the switch of the platform, or erases the platform, can
 * share.
 */
async function withPlatformSwitch(work) {
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [PLATFORM_SWITCH_LOCK_ID]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Sets the switch of the platform, in place of the one that is there: a second one would run out unseen beside it. Who
 * did it stays in the audit trail and in the status every platform administrator sees.
 */
async function setupOwnerDMS(superAdminUserId, settings, { ipAddress } = {}) {
  await ensureTables();

  // Less than a week is one trip away from losing everything, more than a year watches over nobody.
  const interval = checkSwitchSettings(settings, { min: 7 * DAY, max: 366 * DAY });
  const hash = await bcrypt.hash(settings.passphrase, 10);

  const recorded = await withPlatformSwitch(async (client) => {
    const actor = (await client.query('SELECT username FROM users WHERE id = $1', [superAdminUserId])).rows[0];
    if (!actor) throw refusal(409, 'The account no longer exists');
    const { rows } = await client.query(
      `DELETE FROM dead_man_switch d USING users u
        WHERE d.switch_tier = 'owner_global' AND u.id = d.user_id RETURNING d.status, u.username, ${ERASING} AS erasing`
    );
    if (rows.some((row) => row.erasing)) {
      throw refusal(409, 'The switch has run out and is erasing the platform');
    }
    await client.query(
      `INSERT INTO dead_man_switch (
         id, user_id, switch_tier, passphrase_hash, heartbeat_interval_seconds,
         last_heartbeat_at, next_deadline_at, webhook_url, status
       ) VALUES ('dms-owner-master', $1, 'owner_global', $2, $3::bigint, NOW(), NOW() + $3::bigint * INTERVAL '1 second', $4, 'active')`,
      [superAdminUserId, hash, interval, settings.webhook_url || '']
    );
    const replaced = rows.find((row) => row.status === 'active');
    return recordAuditEvent(client, {
      eventType: 'NUKE_SWITCH_SET',
      organizationId: null,
      severity: 'critical',
      actorUserId: superAdminUserId,
      actorUsername: actor.username,
      message:
        `Dead man's switch of the platform set: it erases everything ${interval} seconds after the last check-in` +
        (replaced ? `. It replaces the one ${replaced.username} had set` : ''),
      ipAddress
    });
  });
  forwardAuditEvent(recorded);

  return {
    success: true,
    message: "Owner Dead Man's Switch configured"
  };
}

/**
 * Turns the switch of the platform off: nothing is erased when nobody checks in. It takes what replacing it by one with
 * another deadline takes, so it opens nothing new. Once it erases, it cannot be stopped.
 */
async function turnOffOwnerDMS(superAdminUserId, { ipAddress } = {}) {
  await ensureTables();

  const recorded = await withPlatformSwitch(async (client) => {
    const actor = (await client.query('SELECT username FROM users WHERE id = $1', [superAdminUserId])).rows[0];
    if (!actor) throw refusal(409, 'The account no longer exists');
    const { rows } = await client.query(
      `DELETE FROM dead_man_switch d USING users u
        WHERE d.switch_tier = 'owner_global' AND u.id = d.user_id RETURNING u.username, ${ERASING} AS erasing`
    );
    if (rows.some((row) => row.erasing)) {
      throw refusal(409, 'The switch has run out and is erasing the platform');
    }
    if (rows.length === 0) throw refusal(409, 'The owner switch is not active');
    return recordAuditEvent(client, {
      eventType: 'NUKE_SWITCH_OFF',
      organizationId: null,
      severity: 'critical',
      actorUserId: superAdminUserId,
      actorUsername: actor.username,
      message: `Dead man's switch of the platform turned off. ${rows[0].username} had set it`,
      ipAddress
    });
  });
  forwardAuditEvent(recorded);

  return { success: true, message: "Owner Dead Man's Switch turned off" };
}

/**
 * Re-confirms owner heartbeat.
 */
async function heartbeatOwnerDMS(superAdminUserId, passphrase) {
  await ensureTables();

  if (!passphrase) throw refusal(401, 'Invalid owner passphrase');

  const pool = getPgPool();
  const armed = (
    await pool.query(
      "SELECT passphrase_hash FROM dead_man_switch WHERE switch_tier = 'owner_global' AND status = 'active'"
    )
  ).rows[0];
  // The stored hash is not a password: presenting it must not authenticate.
  if (armed && !(await bcrypt.compare(passphrase, armed.passphrase_hash))) {
    throw refusal(401, 'Invalid owner passphrase');
  }

  // Only the switch whose passphrase was given: another administrator may be setting a new one.
  const { rows } = await pool.query(
    `${CHECK_IN} WHERE switch_tier = 'owner_global' AND status = 'active' AND passphrase_hash = $1
       RETURNING last_heartbeat_at`,
    [armed?.passphrase_hash]
  );
  if (rows.length === 0) throw refusal(409, 'The owner switch is not active');

  return {
    success: true,
    last_heartbeat_at: rows[0].last_heartbeat_at.getTime() / 1000
  };
}

/**
 * Gets the status of the Owner Dead Man's Switch.
 */
async function getOwnerDMSStatus() {
  await ensureTables();

  const { rows } = await getPgPool().query(
    `SELECT d.*, u.username, d.status = 'active' OR ${ERASING} AS armed, ${SECONDS_LEFT} FROM dead_man_switch d JOIN users u ON u.id = d.user_id
      WHERE d.switch_tier = 'owner_global' ORDER BY armed DESC LIMIT 1`
  );
  const found = rows[0];
  if (!found?.armed) {
    return {
      configured: false,
      status: 'inactive',
      ran_out_without_effect: Boolean(found)
    };
  }

  return {
    configured: true,
    // active, or triggered while it erases everything
    status: found.status,
    set_by: found.username,
    set_at: found.created_at,
    heartbeat_interval_seconds: Number(found.heartbeat_interval_seconds),
    last_heartbeat_at: found.last_heartbeat_at,
    next_deadline_at: found.next_deadline_at,
    seconds_remaining: found.seconds_remaining,
    webhook_url_configured: Boolean(found.webhook_url)
  };
}

/** Whether the caches are empty now. What is there runs out by itself, a day at most, so this is no reason to start again. */
async function clearCaches() {
  inMemoryDms.clear();
  try {
    await clearValkey();
    return true;
  } catch (e) {
    logger.error(`Owner wipe: could not clear Valkey, its keys run out within a day: ${e.message}`);
    return false;
  }
}

/** Runs the erasure, and clears the caches again after its commit: devices went on reporting meanwhile. */
async function eraseUnderLock(work) {
  const result = await withPlatformSwitch(work);
  if (result) result.caches_cleared = await clearCaches();
  return result;
}

/** The empty organisation that a new server starts with. Without it the first account cannot be made. */
async function makeDefaultOrganization(client) {
  await client.query(
    `INSERT INTO organizations (id, name, slug, default_policy, search_domain)
     VALUES ('org-default', 'Default Organization', 'default-org', 'open', 'default-org.neronet')`
  );
  await client.query(
    `INSERT INTO organization_modules (organization_id, module_id, enabled)
     SELECT 'org-default', unnest(ARRAY['nuke', 'deniability', 'onion']), TRUE`
  );
  await client.query(
    `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
     VALUES ('cmp-org-default', 'org-default', 'Default Compartment', 'default', '100.64.0.0/24', FALSE)`
  );
  await client.query('INSERT INTO privacy_settings (history_days) VALUES (90)');
}

/** Does all of `work` or nothing of it, inside the transaction that holds the lock. Says why it could not. */
async function allOrNothing(client, work) {
  await client.query('SAVEPOINT erasure');
  try {
    await work();
    await client.query('RELEASE SAVEPOINT erasure');
    return null;
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT erasure');
    return e;
  }
}

/**
 * Erases the database and the caches: at once where that is possible, or table by table. The switch of the platform goes in
 * the last transaction, and only when everything else is gone: until then the sweep finds it and starts again. Every table
 * is attempted, and one that could not be emptied is reported.
 */
async function eraseEverything(client) {
  const pool = getPgPool();

  // The address is told once, however often this has to start again. Without it the wipe goes ahead all the same.
  try {
    const { rows } = await pool.query(
      "SELECT webhook_url FROM dead_man_switch WHERE switch_tier = 'owner_global' AND webhook_url <> ''"
    );
    if (rows.length > 0 && (await sendWebhookPing(rows[0].webhook_url))) {
      await pool.query("UPDATE dead_man_switch SET webhook_url = '' WHERE switch_tier = 'owner_global'");
    }
  } catch (e) {
    logger.error(`Owner wipe: could not read the webhook address: ${e.message}`);
  }

  // Before the database, so that a server that stops in between does it again.
  await clearCaches();
  await invalidateCanary();

  // From here to the commit nothing may use another connection: it would wait for these tables, and this for it.
  // No CASCADE: a table that is not in the lists stops this and is not emptied with ours. It also runs no triggers, which
  // write down what goes, and gives the files back at once.
  const failed = [];
  const atOnce = () =>
    allOrNothing(client, async () => {
      await client.query(`SET LOCAL lock_timeout = '${TRUNCATE_WAITS}'`);
      await client.query(`TRUNCATE ${[...ERASED, ...ERASED_LAST].join(', ')}`);
      await makeDefaultOrganization(client);
    });
  let refused = await atOnce();
  // Others were writing, and one of the two had to give way.
  for (let again = 0; again < 3 && ['40P01', '55P03'].includes(refused?.code); again++) refused = await atOnce();

  if (refused) {
    logger.warn(`Owner wipe: not at once, so table by table: ${refused.message}`);
    const attempt = async (table, sql = `DELETE FROM ${table}`) => {
      try {
        await pool.query(sql);
      } catch (e) {
        if (!failed.includes(table)) failed.push(table);
        logger.error(`Owner wipe: could not empty ${table}: ${e.message}`);
      }
    };
    for (const table of ERASED) await attempt(table);
    if (failed.length === 0) {
      let table;
      const last = await allOrNothing(client, async () => {
        for (table of ERASED_LAST) await client.query(`DELETE FROM ${table}`);
        table = 'organizations';
        await makeDefaultOrganization(client);
      });
      if (last) {
        failed.push(table);
        logger.error(`Owner wipe: could not empty ${table}: ${last.message}`);
      }
    }
    if (failed.length > 0) {
      // As much as can go without the switch.
      const holdUp = ['users', 'dead_man_switch', 'memberships', 'organizations'];
      for (const table of ERASED_LAST) if (!holdUp.includes(table)) await attempt(table);
      await attempt('dead_man_switch', "DELETE FROM dead_man_switch WHERE switch_tier <> 'owner_global'");
      await attempt(
        'users',
        "DELETE FROM users WHERE id NOT IN (SELECT user_id FROM dead_man_switch WHERE switch_tier = 'owner_global')"
      );
    }
  }

  if (failed.length > 0) {
    logger.error(`NeroNuke: global wipe finished with ${failed.length} table(s) not emptied: ${failed.join(', ')}`);
    return { success: false, message: 'Global wipe incomplete', failed_tables: failed };
  }

  logger.warn('NeroNuke: Global cascading disaster wipe completed.');
  return { success: true, message: 'Global cascading wipe completed' };
}

/**
 * Executes a full cascading wipe of the entire NeroNet database and in-memory stores.
 *
 * requestedBy is the administrator who asked. An erasure takes that account with it, so a second request that waited
 * here for the first, or comes after it, finds the account gone and erases nothing.
 */
async function executeOwnerGlobalCascadingWipe(requestedBy) {
  await ensureTables();
  return eraseUnderLock(async (client) => {
    if (requestedBy && (await client.query('SELECT 1 FROM users WHERE id = $1', [requestedBy])).rowCount === 0) {
      throw refusal(409, 'The erasure has already run');
    }
    return eraseEverything(client);
  });
}

/**
 * Erases the platform once its switch has run out. The claim is committed before anything goes, so that a server that
 * stops half way goes on after it starts again, and a check-in that comes too late is refused.
 */
async function eraseIfDue() {
  const pool = getPgPool();
  const due = `d.switch_tier = 'owner_global' AND (${ERASING} OR (d.status = 'active' AND d.next_deadline_at < NOW() AND ${FRESH}))`;
  if ((await pool.query(`SELECT 1 FROM dead_man_switch d WHERE ${due}`)).rowCount === 0) return false;

  const erased = await eraseUnderLock(async (client) => {
    const claimed = await pool.query(
      `UPDATE dead_man_switch d SET status = 'triggered', erase_started_at = NOW() WHERE ${due}`
    );
    if (claimed.rowCount === 0) return null;
    logger.warn('Owner Dead Man Switch expired! Triggering global cascading wipe...');
    return eraseEverything(client);
  });
  return erased !== null;
}

/**
 * Deletes an account whose timer has run out, unless the timer was taken back, reset or acted on meanwhile: stillDue
 * finds a row only while it stands. The timer is not touched before, so a refusal or a failure leaves it as it was, and
 * one that its owner takes back stays away.
 */
async function destroyIfDue(userId, timer, stillDue) {
  try {
    await executeInstantUserDestruction(userId, null, timer, async (client) => (await stillDue(client)).rowCount > 0);
  } catch (err) {
    logger.error(`Could not destroy account ${userId} (${timer}), retrying next tick: ${err.message}`);
  }
}

/**
 * Gives a switch back the time in which nobody could check in, because the server was off. The sweep looks at each one
 * every minute, so a longer pause was one. Also when only the clock jumped: a machine without a battery starts with a
 * wrong one, and what it adds is taken off again when the time is put right. Never more than the whole time.
 */
function giveBackTimeAway(pool) {
  return pool.query(
    `UPDATE dead_man_switch
        SET next_deadline_at = CASE WHEN NOW() - updated_at BETWEEN INTERVAL '-5 minutes' AND INTERVAL '5 minutes'
              THEN next_deadline_at
              ELSE LEAST(next_deadline_at + (NOW() - updated_at), NOW() + heartbeat_interval_seconds * INTERVAL '1 second') END,
            updated_at = NOW()
      WHERE status = 'active'`
  );
}

/**
 * Checks all active Dead Man's Switches and scheduled deletions for expiration. `dates` is false while the clock may still
 * be wrong: an account to be deleted on a day must not go before it.
 */
async function checkExpiredDeadManSwitches({ dates = true } = {}) {
  await ensureTables();

  // The switch of the platform is acted on by one caller at a time, see eraseIfDue. A person's timer is looked at
  // again inside the transaction that deletes the account. The sweep runs on the elected
  // leader, but a leadership hand-over, a slow tick overlapping the next, or a caller outside the scheduler could
  // otherwise act on the same row twice.
  //
  // Errors are logged. They were swallowed, so a database failure here was
  // indistinguishable from "nothing expired".
  if (!isPostgres()) return;
  const pool = getPgPool();

  try {
    await giveBackTimeAway(pool);
  } catch (err) {
    // Without it a server that was off would erase what somebody could not keep.
    logger.error(`Dead man's switch sweep: ${err.message}`);
    return;
  }

  // 1. Owner global switch
  try {
    if (await eraseIfDue()) return;
  } catch (err) {
    logger.error(`Dead man's switch sweep (owner): ${err.message}`);
  }

  // 2. Personal switches. Whoever is blocked cannot check in: theirs wait, and start anew when the account opens again
  // (migration 123). The same holds for the deletions below.
  try {
    const due = await pool.query(
      `SELECT d.user_id FROM dead_man_switch d JOIN users u ON u.id = d.user_id AND u.status = 'active'
        WHERE d.switch_tier = 'personal_user' AND d.status = 'active' AND d.next_deadline_at < NOW() AND ${FRESH}`
    );
    for (const { user_id: uid } of due.rows) {
      logger.info(`Personal Dead Man Switch expired for user ${uid}. Silently wiping account...`);
      await destroyIfDue(uid, 'dms_timer', (client) =>
        client.query(
          `SELECT 1 FROM dead_man_switch d JOIN users u ON u.id = d.user_id AND u.status = 'active'
            WHERE d.user_id = $1 AND d.switch_tier = 'personal_user' AND d.status = 'active'
              AND d.next_deadline_at < NOW() AND ${FRESH} FOR UPDATE`,
          [uid]
        )
      );
    }
  } catch (err) {
    logger.error(`Dead man's switch sweep (personal): ${err.message}`);
  }

  // 3. Scheduled deletions
  if (!dates) return;
  try {
    const due = await pool.query("SELECT id FROM users WHERE scheduled_deletion_at <= NOW() AND status = 'active'");
    for (const { id: uid } of due.rows) {
      logger.info(`Scheduled deletion deadline reached for user ${uid}. Executing wipe...`);
      await destroyIfDue(uid, 'scheduled_timer', (client) =>
        client.query(
          "SELECT 1 FROM users WHERE id = $1 AND scheduled_deletion_at <= NOW() AND status = 'active' FOR UPDATE",
          [uid]
        )
      );
    }
  } catch (err) {
    logger.error(`Dead man's switch sweep (scheduled deletions): ${err.message}`);
  }
}

module.exports = {
  ensureTables,
  executeInstantUserDestruction,
  scheduleUserDestruction,
  cancelScheduledUserDestruction,
  getUserNukeStatus,
  setupPersonalDMS,
  unlockPersonalDMS,
  heartbeatPersonalDMS,
  getPersonalDMSStatus,
  setupOwnerDMS,
  turnOffOwnerDMS,
  heartbeatOwnerDMS,
  getOwnerDMSStatus,
  executeOwnerGlobalCascadingWipe,
  checkExpiredDeadManSwitches
};
