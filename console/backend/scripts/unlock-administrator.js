#!/usr/bin/env node
// Opens the locked account of an administrator again, when no other is left to do it in the console (ADR 0060).
// Usage: node scripts/unlock-administrator.js <user name>. Prints a new password; an authenticator stays as it was.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getPgPool, closeDatabase } = require('../db/index');
const EnrollmentService = require('../services/EnrollmentService');
const { recordAuditEvent } = require('../utils/audit');

/** Returns the new password, or null when there is no locked administrator of that name or another one is at work. */
async function unlock(username) {
  const password = crypto.randomBytes(15).toString('base64url');
  const hash = await bcrypt.hash(password, 10);
  return EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE users SET status = 'active', password_hash = $2, does_not_count = array_remove(does_not_count, 'password_hash'), updated_at = NOW()
        WHERE username = $1 AND role = 'super-admin' AND status <> 'active'
          AND NOT EXISTS (SELECT 1 FROM users WHERE role = 'super-admin' AND status = 'active')
        RETURNING id, organization_id`,
      [username, hash]
    );
    if (rows.length === 0) return null;
    await recordAuditEvent(client, {
      eventType: 'ADMINISTRATOR_UNLOCKED',
      organizationId: rows[0].organization_id,
      severity: 'critical',
      actorUsername: 'server operator',
      targetId: rows[0].id,
      targetType: 'user',
      message: `The administrator ${username} was unlocked on the server and given a new password`
    });
    return password;
  });
}

/** What to do next, where the switch of the platform is armed: it goes on running while its owner is locked out. */
async function checkInReminder() {
  const { rows } = await getPgPool().query(
    "SELECT next_deadline_at FROM dead_man_switch WHERE switch_tier = 'owner_global' AND status = 'active'"
  );
  if (rows.length === 0) return null;
  return (
    "The dead man's switch of the platform is armed and erases everything on this server at " +
    `${rows[0].next_deadline_at.toISOString()}. Sign in and check in to it now, or set it again.`
  );
}

async function main() {
  const username = process.argv[2];
  if (!username) throw new Error('usage: node scripts/unlock-administrator.js <user name>');
  const password = await unlock(username);
  if (!password) throw new Error('no locked administrator has this name, or another administrator is at work');
  console.log(`New password of ${username}: ${password}`);
  const reminder = await checkInReminder();
  if (reminder) console.log(reminder);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}

module.exports = { unlock, checkInReminder };
