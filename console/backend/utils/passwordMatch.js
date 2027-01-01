const bcrypt = require('bcryptjs');

// What a password is compared with where none is stored. Nothing matches it.
const NO_PASSWORD = '$2a$10$wN3t8gX1ZkGkR0e2M8t0y.9gZ0n4p7s2e6u1v8w5x9y2z3a4b5c6d';
const BCRYPT_LENGTH = 60;

/** Whether this is the password behind the hash. It does the same work where there is none, so the time tells nothing. */
async function matches(password, hash) {
  const stored = typeof hash === 'string' && hash.length === BCRYPT_LENGTH;
  const same = await bcrypt.compare(password, stored ? hash : NO_PASSWORD).catch(() => false);
  return stored && same;
}

module.exports = { matches };
