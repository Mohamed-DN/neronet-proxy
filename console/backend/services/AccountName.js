/** The names people sign in with. "Bob" and "bob" are one name for whoever reads them, so only one of them can be made. */
const { randomBytes } = require('node:crypto');

async function isTaken(client, name) {
  return (await client.query('SELECT 1 FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [name])).rowCount > 0;
}

/** Names that others would take for this server or whoever runs it. Nobody gets one from an address by itself. */
const OFFICIAL = /^(admin|administrator|root|system|support|owner|neronet|nerofs|neroid)$/i;

const firstPart = (text) =>
  text
    .split('@')[0]
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .slice(0, 40);

/**
 * A name for somebody who comes from an identity provider: the first part of what they are called there, in the order given,
 * and more only where each is taken.
 */
async function firstFree(client, ...called) {
  const names = called.filter((text) => typeof text === 'string').map(firstPart);
  for (const name of names) {
    if (name.length >= 3 && !OFFICIAL.test(name) && !(await isTaken(client, name))) return name;
  }
  return `${names.find(Boolean) || 'sso'}-${randomBytes(2).toString('hex')}`;
}

module.exports = { isTaken, firstFree };
