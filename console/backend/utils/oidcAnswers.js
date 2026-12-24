const { OidcError } = require('../services/OidcProtocol');
const { SessionAuthorityError } = require('../services/SessionAuthority');
const logger = require('./logger');

/** What went wrong with a sign-in at an identity provider, when it is for the person to read; the rest goes to the log. */
function refuseOidc(res, status, err) {
  if (err instanceof OidcError || err instanceof SessionAuthorityError)
    return res.status(err.status || status).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
  logger.error(`Sign-in with an identity provider failed: ${err.message}`);
  return res.status(status).json({ error: 'Sign-in with the identity provider failed' });
}

module.exports = { refuseOidc };
