const bcrypt = require('bcryptjs');

// What the people of these tests type when they are asked for their own password.
const OWN_PASSWORD = 'own-Password-1';
const OWN_PASSWORD_HASH = bcrypt.hashSync(OWN_PASSWORD, 4);

/**
 * The accounts and roles there are, and those made from here on, count as two days old, as those of a real installation are: erasing for good
 * does not count anybody who became an administrator within the last day. Only in the database of the test.
 */
async function makeAccountsLongStanding(pool) {
  for (const table of ['users', 'memberships']) {
    await pool.query(`UPDATE ${table} SET authority_since = NOW() - INTERVAL '2 days'`);
    await pool.query(`ALTER TABLE ${table} ALTER COLUMN authority_since SET DEFAULT NOW() - INTERVAL '2 days'`);
  }
}

module.exports = { makeAccountsLongStanding, OWN_PASSWORD, OWN_PASSWORD_HASH };
