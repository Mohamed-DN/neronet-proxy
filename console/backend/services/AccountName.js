/** The names people sign in with. "Bob" and "bob" are one name for whoever reads them, so only one of them can be made. */
const { randomBytes } = require('node:crypto');

async function isTaken(client, name) {
  return (await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [name])).rowCount > 0;
}

/** Names that others would take for this server or whoever runs it. Nobody gets one from an address by itself. */
const OFFICIAL = /^(admin|administrator|root|system|support|owner|neronet|nerofs|neroid)$/i;

/** A name for somebody who comes from an identity provider: the first part of their address, and more only where that is taken. */
async function fromAddress(client, email) {
  const short =
    email
      .split('@')[0]
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .slice(0, 40) || 'sso';
  if (short.length >= 3 && !OFFICIAL.test(short) && !(await isTaken(client, short))) return short;
  return `${short}-${randomBytes(2).toString('hex')}`;
}

module.exports = { isTaken, fromAddress };
