/**
 * The organisation an account works in, and the seed of its second factor, which is sealed with the key of that organisation:
 * moved without it, the person could not sign in any more.
 */
const logger = require('../utils/logger');
const { CryptoShreddingService, KeyShreddedError } = require('./CryptoShreddingService');

/** The seed of somebody's second factor, or undefined where it could not be opened: then it is left as it is. */
async function seedOf(client, person) {
  try {
    return await CryptoShreddingService.openForOrg(person.organization_id, person.totp_secret, client);
  } catch (err) {
    if (!(err instanceof KeyShreddedError)) {
      logger.error(`The second factor of ${person.id} cannot be read: ${err.message}`);
    }
    return undefined;
  }
}

/** Puts an account in an organisation, or in none, with the seed that was read where it was before. */
async function settle(client, person, organizationId, seed) {
  const sealed =
    seed === undefined
      ? person.totp_secret
      : await CryptoShreddingService.sealForOrg(organizationId, seed, client).catch((err) => {
          if (err instanceof KeyShreddedError) return person.totp_secret;
          throw err;
        });
  await client.query('UPDATE users SET organization_id = $2, totp_secret = $3 WHERE id = $1', [
    person.id,
    organizationId,
    sealed
  ]);
}

/** Both at once, while the organisation they leave is still there. */
async function moveAccount(client, userId, organizationId) {
  const { rows } = await client.query('SELECT id, organization_id, totp_secret FROM users WHERE id = $1 FOR UPDATE', [
    userId
  ]);
  if (rows[0]) await settle(client, rows[0], organizationId, await seedOf(client, rows[0]));
}

module.exports = { moveAccount, seedOf, settle };
