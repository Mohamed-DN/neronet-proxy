/** The device that tells the platform's administrators when this server does not answer (ADR 0085). */
const express = require('express');
const router = express.Router();
const ServerWatch = require('../services/ServerWatch');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireSuperAdmin } = require('../middleware/rbac');

router.use(authenticateToken, resolveUserOrg, requireSuperAdmin);

const orgOf = (req) => req.user.organization_id || 'org-default';
const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};
/** Also to turn it off: whoever has only a stolen session must not silence it first. */
const ownPasswordFor = (what) =>
  requireOwnPassword({
    field: 'current_password',
    eventType: 'SERVER_WATCH_REJECTED',
    what,
    severity: 'warn',
    freshSignIn: true
  });
const show = async (req, res) => res.json(await ServerWatch.view(orgOf(req)));

router.get('/', route(show));

router.put(
  '/',
  (req, res, next) =>
    typeof req.body?.node_id === 'string' && /^[\x21-\x7e]{1,255}$/.test(req.body.node_id)
      ? next()
      : res.status(400).json({ error: 'node_id names the device', code: 'invalid_request' }),
  ownPasswordFor('Device that watches the server not chosen'),
  route(async (req, res) => {
    await ServerWatch.choose(orgOf(req), req.body.node_id, req.user, {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      ipAddress: req.ip
    });
    await show(req, res);
  })
);

router.delete(
  '/',
  ownPasswordFor('Watch over the server not turned off'),
  route(async (req, res) => {
    await ServerWatch.turnOff(orgOf(req), req.user, req.ip);
    await show(req, res);
  })
);

router.post(
  '/trial',
  route(async (req, res) => {
    await ServerWatch.askTrial(orgOf(req), req.user, req.ip);
    await show(req, res);
  })
);

module.exports = router;
