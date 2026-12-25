/**
 * The address of an account: what counts as one, and that no two accounts have the same, however it is written.
 *
 * The unique index of migration 119 is missing where accounts shared an address before it, so whoever writes
 * users.email asks isTaken() first, in the same transaction.
 */
const MAX_LENGTH = 255;
// The same rule as the CHECK in migration 058.
const PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// Placeholder addresses given to accounts that have none; not addresses anyone owns.
const RESERVED = /@sovereign\.local$|\.invalid$/;
// The first half of a two-part advisory lock; the second is the address.
const LOCK = 119;

class EmailError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isReserved = (email) => RESERVED.test(email.toLowerCase());

/** `raw` without the spaces around it, or null when it is not an address. */
function parse(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim();
  return email.length <= MAX_LENGTH && PATTERN.test(email) ? email : null;
}

/**
 * Whether another account than `exceptUserId` has the address, also as its username: sign-in takes that first. Nobody
 * else can take it until the transaction ends.
 */
async function isTaken(client, email, exceptUserId = null) {
  await client.query('SELECT pg_advisory_xact_lock($1, hashtext(lower($2)))', [LOCK, email]);
  const { rowCount } = await client.query(
    'SELECT 1 FROM users WHERE lower($1) IN (lower(email), lower(username)) AND id IS DISTINCT FROM $2 LIMIT 1',
    [email, exceptUserId]
  );
  return rowCount > 0;
}

/** What a request sent, as an address, or an error for the client. */
function read(raw) {
  const email = parse(raw);
  if (!email) throw new EmailError(400, 'invalid_email', 'email must be a valid address of at most 255 characters');
  return email;
}

async function take(client, email, exceptUserId = null) {
  if (await isTaken(client, email, exceptUserId)) {
    throw new EmailError(409, 'email_taken', 'An account already uses that email address');
  }
}

/**
 * Refuses a new username with "@" that is not the account's own address: sign-in takes an identifier as a username
 * first, so such a name belongs to whoever holds the address.
 */
function checkUsername(username, email) {
  const name = String(username);
  if (name.includes('@') && name.toLowerCase() !== email.toLowerCase()) {
    throw new EmailError(400, 'invalid_username', 'A username with "@" must be the email address of the account');
  }
}

module.exports = { EmailError, isReserved, parse, isTaken, read, take, checkUsername };
