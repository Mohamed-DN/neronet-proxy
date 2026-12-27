/**
 * What other programs may read and do with a key (ADR 0084). This router knows five things and nothing else, and no route
 * of the console takes a key. Whoever has the key is no person: req.user is never set here.
 */
const express = require('express');
const BotMessages = require('../services/BotMessages');
const ConnectAnswers = require('../services/ConnectAnswers');
const ConnectKeys = require('../services/ConnectKeys');
const ConnectWake = require('../services/ConnectWake');
const logger = require('../utils/logger');
const requestLogger = require('../middleware/logger');
const requestMetrics = require('../middleware/requestMetrics');
const {
  connectAddressLimiter,
  connectBotLimiter,
  connectKeyLimiter,
  connectTellLimiter,
  connectWakeLimiter
} = require('../middleware/rateLimit');

const router = express.Router();

router.use(requestLogger, requestMetrics, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  // No redirect: the key has already crossed the network in the clear, and a redirect would hide it.
  if (!req.secure) return res.status(403).json({ error: 'https is needed here', code: 'https_needed' });
  return next();
});
router.use(connectAddressLimiter);

/** One answer for a key that is unknown, ended or too old, and for one whose maker is gone. */
router.use(async (req, res, next) => {
  try {
    const [, key] = /^Bearer (\S+)$/i.exec(req.headers.authorization || '') || [];
    req.connectKey = await ConnectKeys.find(key);
    if (req.connectKey) return next();
    return res.status(401).json({ error: 'this key does not work', code: 'key_refused' });
  } catch (err) {
    return next(err);
  }
});
router.use(connectKeyLimiter);

const may = (what) => (req, res, next) =>
  req.connectKey.can.includes(what)
    ? next()
    : res.status(403).json({ error: `this key was not made for ${what}`, code: 'not_for_this_key' });

const reads = (what) => [
  may(what),
  async (req, res, next) => {
    try {
      res.json({ [what]: await ConnectAnswers[what](req.connectKey.organization_id) });
    } catch (err) {
      next(err);
    }
  }
];

router.get('/v1/devices', reads('devices'));
router.get('/v1/services', reads('services'));
router.get('/v1/alerts', reads('alerts'));

router.post('/v1/wake', may('wake'), connectWakeLimiter, async (req, res, next) => {
  try {
    await ConnectWake.ask(req.connectKey, { ipAddress: req.ip });
    res.status(202).json({ asked: true });
  } catch (err) {
    next(err);
  }
});

// The one body that is read here. Other programs send more than the text along; it is passed over.
const readBody = express.json({ limit: '64kb' });

/** What cannot be read is refused in our own words: those of the parser quote what was sent. */
const readSaid = (req, res, next) =>
  readBody(req, res, (err) => {
    try {
      if (err) {
        const long = err.status === 413;
        throw Object.assign(new Error(long ? 'the request is too long' : 'the request is no JSON'), {
          status: long ? 413 : 400,
          code: long ? 'too_long' : 'invalid_request'
        });
      }
      req.said = BotMessages.read(req.body);
      next();
    } catch (refused) {
      next(refused);
    }
  });

// Told through the bot of the key (ADR 0102). The answer says nothing about who reads it.
router.post('/v1/tell', may('tell'), readSaid, connectTellLimiter, connectBotLimiter, async (req, res, next) => {
  try {
    await BotMessages.take(req.connectKey, req.said);
    res.status(202).json({ taken: true });
  } catch (err) {
    if (err.retryAfter) res.set('Retry-After', String(err.retryAfter));
    next(err);
  }
});

router.use((req, res) => res.status(404).json({ error: 'there is nothing here', code: 'not_found' }));

// eslint-disable-next-line no-unused-vars -- Express knows an error handler by its four arguments
router.use((err, req, res, next) => {
  if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
  logger.error(`[CONNECT] ${req.method} ${req.path} failed: ${err.message}`);
  return res.status(500).json({ error: 'Internal Server Error' });
});

module.exports = router;
