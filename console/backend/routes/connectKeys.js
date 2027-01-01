/** Keys for other programs (ADR 0084), for who runs the organisation. What a key opens is in routes/connect.js. */
const express = require('express');
const router = express.Router();
const ConnectKeys = require('../services/ConnectKeys');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireAdministrator } = require('../middleware/rbac');
const { parseDeviceName } = require('../utils/deviceName');
const { sightOf } = require('../services/HiddenGroups');
const { looksLikeOurs } = require('../utils/productNames');

router.use(authenticateToken, resolveUserOrg, requireAdministrator);

const orgOf = (req) => req.user.organization_id || 'org-default';
const sight = (req) => sightOf(req.user);
const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });

const route = (handler) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};

function wantedOf(body) {
  const { can, days = ConnectKeys.DEFAULT_DAYS, wake_service_id: wakeServiceId = null, bot_id: botId = null } = body;
  const name = parseDeviceName(body.name);
  if (!name) throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
  if (!Array.isArray(can) || can.length === 0 || can.some((c) => !ConnectKeys.CAN.includes(c))) {
    throw bad(`can must name at least one of ${ConnectKeys.CAN.join(', ')}`);
  }
  if (!Number.isInteger(days) || days < 1 || days > ConnectKeys.MAX_DAYS) {
    throw bad(`days must be between 1 and ${ConnectKeys.MAX_DAYS}`);
  }
  const isId = (id) => typeof id === 'string' && id !== '' && id.length <= 64 && !id.includes('\0');
  if (can.includes('wake') ? !isId(wakeServiceId) : wakeServiceId !== null) {
    throw bad('wake_service_id goes with wake, and names what may be woken');
  }
  // A key that tells does nothing else, and its name stands above what it tells.
  if (can.includes('tell') ? can.some((c) => c !== 'tell') || !isId(botId) : botId !== null) {
    throw bad('tell goes alone, and with bot_id, which names the bot');
  }
  if (can.includes('tell') && looksLikeOurs(name)) {
    throw bad('name must not be the name of one of our products', 'invalid_name');
  }
  return { name, can, days, wakeServiceId, botId };
}

router.get(
  '/',
  route(async (req, res) => {
    res.json({ keys: await ConnectKeys.list(orgOf(req), { sight: sight(req) }) });
  })
);

/** Looked at before the password is asked for: a wrong name must not cost a try. */
const readWanted = route(async (req, res) => {
  req.wantedKey = wantedOf(req.body && typeof req.body === 'object' ? req.body : {});
});

router.post(
  '/',
  (req, res, next) => readWanted(req, res, next).then(() => req.wantedKey && next()),
  requireOwnPassword({
    field: 'current_password',
    eventType: 'CONNECT_KEY_REJECTED',
    what: 'Key for another program not made',
    severity: 'warn',
    freshSignIn: true
  }),
  route(async (req, res) => {
    const key = await ConnectKeys.create(orgOf(req), req.wantedKey, req.user, {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      sight: sight(req),
      ipAddress: req.ip
    });
    res.status(201).json({ key });
  })
);

router.delete(
  '/:id',
  route(async (req, res) => {
    const ended = await ConnectKeys.end(orgOf(req), req.params.id, req.user, { ipAddress: req.ip });
    res.json({ ended: ended.id });
  })
);

module.exports = router;
