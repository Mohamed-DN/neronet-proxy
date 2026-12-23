const bcrypt = require('bcryptjs');

// What the people of these tests type when they are asked for their own password.
const OWN_PASSWORD = 'own-Password-1';
const OWN_PASSWORD_HASH = bcrypt.hashSync(OWN_PASSWORD, 4);

/**
 * Accounts and roles made from here on count as two days old, as those of a real installation are: erasing for good
 * does not count anybody who became an administrator within the last day. Only in the database of the test.
 */
async function makeAccountsLongStanding(pool) {
  for (const table of ['users', 'memberships']) {
    await pool.query(`ALTER TABLE ${table} ALTER COLUMN authority_since SET DEFAULT NOW() - INTERVAL '2 days'`);
  }
}

module.exports = { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH };
