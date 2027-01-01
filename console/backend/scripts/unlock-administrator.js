#!/usr/bin/env node
// Lets an administrator of the platform in again whose own password does not work any more: the account was locked, the
// password was forgotten, or somebody else chose it (ADR 0060). For when no other administrator can do it in the console.
// Usage: node scripts/unlock-administrator.js <user name> [--anyway]. Prints a new password; an authenticator stays as it
// was (scripts/reset-authenticator.js). The apps of this person are cut off, so not from afar over NeroNet.
// --anyway: also while there is another active administrator.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { getPgPool, closeDatabase } = require('../db/index');
const { revokeUserSessionsWithClient } = require('../services/ConsoleSessionService');
const EnrollmentService = require('../services/EnrollmentService');
const Oidc = require('../services/OidcService');
const SharedSignIn = require('../services/SharedSignIn');
const { recordAuditEvent } = require('../utils/audit');

const OPERATOR = 'server operator';

/**
 * Returns { password }, or { others } with the names of the administrators that are at work, or null where no administrator
 * has this name.
 *
 * Whoever had the account may have left ways of their own into it, so every one of them ends, not the password alone. The
 * account is closed and opened again: with the first go the keys for programs, the links to services and the commands in
 * Telegram that it made, and the second gives its deletion and its dead man's switch their time again, all by triggers on
 * the status, as for any account that is blocked. The passkeys go with the password.
 */
async function unlock(username, { anyway = false } = {}) {
  const password = crypto.randomBytes(15).toString('base64url');
  const hash = await bcrypt.hash(password, 10);
  const { roleChange, ...done } = await EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query(
      "SELECT id, username, status, organization_id FROM users WHERE role = 'super-admin' ORDER BY id FOR UPDATE"
    );
    const person = rows.find((row) => row.username === username);
    if (!person) return { nobody: true };
    const others = rows.filter((row) => row !== person && row.status === 'active').map((row) => row.username);
    if (others.length > 0 && !anyway) return { others };

    const account = await SharedSignIn.person(client, person.id);
    const provider = (
      await client.query('SELECT organization_id FROM organization_oidc_configs WHERE id = $1', [account.oidc_idp_id])
    ).rows[0];
    const change = provider && (await SharedSignIn.takeBack(client, account, provider.organization_id));
    await client.query("UPDATE users SET status = 'revoked' WHERE id = $1", [person.id]);
    await client.query(
      `UPDATE users SET status = 'active', password_hash = $2, password_hash_root = NULL, password_hash_stealth_wipe = NULL,
              password_hash_nuclear_wipe = NULL, password_set_by_other_at = NOW(), authority_since = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [person.id, hash]
    );
    await revokeUserSessionsWithClient(client, person.id);
    const locked = person.status !== 'active';
    await recordAuditEvent(client, {
      eventType: locked ? 'ADMINISTRATOR_UNLOCKED' : 'USER_PASSWORD_CHANGE',
      organizationId: person.organization_id,
      severity: 'critical',
      actorUsername: OPERATOR,
      targetId: person.id,
      targetType: 'user',
      message: locked
        ? `The administrator ${username} was unlocked on the server and given a new password`
        : `The administrator ${username} was given a new password on the server; every session ended`
    });
    return { password, roleChange: change };
  });
  await Oidc.noteRoleChange(roleChange);
  return done.nobody ? null : done;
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
  const [username, option] = process.argv.slice(2);
  if (!username || (option && option !== '--anyway')) {
    throw new Error('usage: node scripts/unlock-administrator.js <user name> [--anyway]');
  }
  const done = await unlock(username, { anyway: option === '--anyway' });
  if (!done) throw new Error('no administrator of the platform has this name');
  if (done.others) {
    throw new Error(
      `another administrator can do this in the console: ${done.others.join(', ')}. ` +
        'If that account is not in good hands, repeat the command with --anyway at the end.'
    );
  }
  console.log(`New password of ${username}: ${done.password}`);
  console.log(
    [
      'Everything else that opened this account has ended: additional passwords, passkeys, API keys, links to services,',
      'commands in Telegram, the connection to the shared sign-in, all sessions and the apps signed in to this account.',
      'Those apps are cut off from the network until they sign in again.',
      'Next: sign in, choose a password of your own and set up again what you need.',
      'If somebody else had the account, look at what this does not end: other users, devices, the Telegram chats and',
      "browsers that receive alerts, a date for deleting this account, its dead man's switch."
    ].join('\n')
  );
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
