/**
 * What a program does with a management key (ADR 0108). Beside /api/connect, before everything that belongs to a browser
 * or a person: req.user is never set here, and no route of the console takes such a key.
 */
const express = require('express');
const ManageAnswers = require('../services/ManageAnswers');
const ManageKeys = require('../services/ManageKeys');
const ManagePlans = require('../services/ManagePlans');
const Signature = require('../services/ManageSignature');
const logger = require('../utils/logger');
const requestLogger = require('../middleware/logger');
const requestMetrics = require('../middleware/requestMetrics');
const { cameFromInside } = require('../utils/insideAddress');
const { ownWords } = require('../services/serviceFields');
const { manageAddressLimiter, manageKeyLimiter } = require('../middleware/rateLimit');

const router = express.Router({ caseSensitive: true, strict: true });
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

router.use(requestLogger, requestMetrics, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!req.secure) return res.status(403).json({ error: 'https is needed here', code: 'https_needed' });
  // The name of the console may be reachable from everywhere. This is not.
  if (!cameFromInside(req)) return res.status(404).json({ error: 'there is nothing here', code: 'not_found' });
  return next();
});
router.use(manageAddressLimiter);

const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (err) {
    next(err);
  }
};

/** Which server this is, for the signature. Nothing else is told to somebody without a key. */
router.get(
  '/v1/server',
  route(async (req, res) => {
    res.json({ server: await Signature.serverId() });
  })
);

// As it came: the signature is over these bytes.
const readBody = express.raw({ type: () => true, limit: '16kb', inflate: false });
router.use((req, res, next) =>
  readBody(req, res, (err) => {
    if (!err) return next();
    return next(
      err.status === 413
        ? refuse(413, 'too_long', 'the request is too long')
        : refuse(400, 'invalid_request', 'the body cannot be read')
    );
  })
);

/** A program asks to be connected. It signs with the key it asks for, and what it says of itself is only shown. */
router.post(
  '/v1/asks',
  route(async (req, res) => {
    const claim = Signature.claimOf(req);
    const { public_key: publicKey, program, ...other } = Signature.objectOf(req.body);
    if (Object.keys(other).length > 0 || !Signature.keyOf(publicKey)) {
      throw refuse(400, 'invalid_request', 'public_key must be a point of P-256 in base64, and program a name');
    }
    await Signature.check(claim, publicKey);
    const name = ownWords(program, 'program').slice(0, 64);
    res.status(201).json(await ManageKeys.ask({ publicKey, program: name, from: req.ip }));
  })
);

router.use(
  route(async (req, res, next) => {
    const claim = Signature.claimOf(req);
    const key = await ManageKeys.find(claim.fingerprint);
    await Signature.check(claim, key?.public_key);
    if (key.first_today) await ManageKeys.used(key.id);
    req.manageKey = key;
    next();
  })
);
router.use(manageKeyLimiter);

/** What this key is for. A program that waits to be connected asks here until it is answered. */
router.get(
  '/v1/me',
  route(async (req, res) => {
    const { name, can, expires_at, fingerprint } = req.manageKey;
    res.json({ name, can, expires_at, words: Signature.wordsOf(fingerprint) });
  })
);

router.post(
  '/v1/plans',
  route(async (req, res) => {
    const plan = await ManagePlans.prepare(req.manageKey, Signature.objectOf(req.body), { ipAddress: req.ip });
    res.status(plan.state === 'waiting' ? 202 : 200).json({ plan });
  })
);
router.get(
  '/v1/plans/:id',
  route(async (req, res) => {
    res.json({ plan: await ManagePlans.state(req.manageKey, req.params.id) });
  })
);

for (const area of Object.keys(ManageKeys.AREAS)) {
  router.get(
    `/v1/${area}`,
    route(async (req, res) => {
      if (!req.manageKey.can[area]) throw refuse(403, 'not_for_this_key', `this key was not made for ${area}`);
      res.json({ [area]: await ManageAnswers[area](req.manageKey.organization_id) });
    })
  );
}

router.use((req, res) => res.status(404).json({ error: 'there is nothing here', code: 'not_found' }));

// eslint-disable-next-line no-unused-vars -- Express knows an error handler by its four arguments
router.use(async (err, req, res, next) => {
  const refusal = await ManagePlans.refusalOf(err);
  if (refusal) return res.status(refusal.status).json(refusal.body);
  logger.error(`[MANAGE] ${req.method} ${req.path} failed: ${err.message}`);
  return res.status(500).json({ error: 'Internal Server Error' });
});

module.exports = router;
