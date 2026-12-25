#!/usr/bin/env node
// Takes away the lost authenticator of an owner or of an administrator of the platform, when their recovery codes are
// gone too. In the console an owner does this for a member. A new one is set up at the next sign-in.
// Usage: node scripts/reset-authenticator.js <user name>
const { getPgPool, closeDatabase } = require('../db/index');
const EnrollmentService = require('../services/EnrollmentService');
const { dropAuthenticator } = require('../services/MemberStanding');
const { recordAuditEvent } = require('../utils/audit');

const OPERATOR = 'server operator';

/** Returns whether there was one to take away. */
function resetAuthenticator(username) {
  return EnrollmentService.transaction(async (client) => {
    const { rows } = await client.query(
      'SELECT id, organization_id FROM users WHERE username = $1 AND totp_enabled FOR UPDATE',
      [username]
    );
    if (rows.length === 0) return false;
    await dropAuthenticator(client, rows[0], OPERATOR);
    await recordAuditEvent(client, {
      eventType: 'AUTH_MFA_RESET',
      organizationId: rows[0].organization_id,
      severity: 'critical',
      actorUsername: OPERATOR,
      targetId: rows[0].id,
      targetType: 'user',
      message: `The authenticator of ${username} was taken away on the server: a new one is set up at the next sign-in`
    });
    return true;
  });
}

async function main() {
  const username = process.argv[2];
  if (!username) throw new Error('usage: node scripts/reset-authenticator.js <user name>');
  if (!(await resetAuthenticator(username))) throw new Error('nobody of this name has an authenticator');
  console.log(`Done. At the next sign-in ${username} types the password and sets up a new authenticator.`);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}

module.exports = { resetAuthenticator };
