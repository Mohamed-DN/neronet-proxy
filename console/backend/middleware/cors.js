const cors = require('cors');
const config = require('../config/env');

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/**
 * Whether a browser origin may read responses with credentials.
 *
 * Only the configured origins, plus localhost outside production. This used to answer
 * yes to every origin, so any page -- another site under the same registrable domain
 * with a script of its own, for one -- could read authenticated responses of the legacy
 * cookie session (security review, 10 November 2026, M1). A request with no Origin
 * header is not a browser cross-origin request (curl, the Go nodes, same-origin GETs)
 * and is not CORS's to judge.
 */
function originAllowed(origin, { production = config.IS_PRODUCTION } = {}) {
  if (!origin) return true;
  if (config.CORS_ORIGINS.includes(origin)) return true;
  // "*" would let every page on the internet read a signed-in person's answers.
  return !production && (config.CORS_ORIGINS.includes('*') || LOCAL_ORIGIN.test(origin));
}

const corsOptions = {
  origin: function (origin, callback) {
    // false, not an error: the request is still answered, without the headers that
    // would let a foreign page read the answer.
    callback(null, originAllowed(origin));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],
  credentials: true
};

/**
 * Turns away a change asked for by a page that is not one of ours. SameSite does not: a page at another name of the same
 * domain, such as a service of the network with a name of its own, is the same site to a browser, which sends it our
 * cookies along with a plain form. A program that is not a browser sends neither header.
 */
function refuseForeignChanges(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const { origin } = req.headers;
  const from = req.headers['sec-fetch-site'];
  const ours = from
    ? ['same-origin', 'none'].includes(from)
    : !origin || origin === `${req.protocol}://${req.headers.host}`;
  if (ours || (origin && originAllowed(origin))) return next();
  return res.status(403).json({ error: 'This page may not change anything here', code: 'foreign_origin' });
}

module.exports = cors(corsOptions);
module.exports.refuseForeignChanges = refuseForeignChanges;
module.exports.originAllowed = originAllowed;
