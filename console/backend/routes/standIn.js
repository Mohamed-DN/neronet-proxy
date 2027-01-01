/** Survival mode (ADR 0097): how it stands, and what the platform's administrators decide about it. */
const express = require('express');
const router = express.Router();
const StandIn = require('../services/StandIn');
const RoleGroups = require('../services/RoleGroups');
const { sightOf } = require('../services/HiddenGroups');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireSuperAdmin } = require('../middleware/rbac');

router.use(authenticateToken, resolveUserOrg, requireSuperAdmin);

const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (await RoleGroups.answer(err, sightOf(req.user), res)) return;
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};
const ownPasswordFor = (what) =>
  requireOwnPassword({
    field: 'current_password',
    eventType: 'STAND_IN_REJECTED',
    what,
    severity: 'warn',
    freshSignIn: true
  });
const byCaller = (req) => ({
  proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
  ipAddress: req.ip
});
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const show = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await StandIn.view(req.user));
};

router.get('/', route(show));

router.post(
  '/prepare',
  route(async (req, res) => {
    await StandIn.prepare(req.user, req.ip);
    await show(req, res);
  })
);

router.put(
  '/',
  ownPasswordFor('Survival mode not switched on'),
  route(async (req, res) => {
    await StandIn.turnOn(req.body, req.user, byCaller(req));
    await show(req, res);
  })
);

router.delete(
  '/',
  ownPasswordFor('Survival mode not switched off'),
  route(async (req, res) => {
    await StandIn.turnOff(req.user, req.ip);
    await show(req, res);
  })
);

router.post(
  '/codes',
  ownPasswordFor('Codes for survival mode not made'),
  route(async (req, res) => {
    const codes = await StandIn.makeCodes(req.user, byCaller(req));
    res.set('Cache-Control', 'no-store').json({ codes });
  })
);

router.post(
  '/drill',
  ownPasswordFor('Drill of survival mode not begun'),
  route(async (req, res) => {
    await StandIn.startDrill(req.user, byCaller(req));
    await show(req, res);
  })
);

router.delete(
  '/drill',
  route(async (req, res) => {
    await StandIn.stopDrill(req.user, req.ip);
    await show(req, res);
  })
);

router.post(
  '/held/:id',
  route(async (req, res) => {
    const { decision } = req.body || {};
    if (!['yes', 'leave'].includes(decision) || !UUID.test(req.params.id)) {
      return res.status(400).json({ error: 'decision is yes or leave', code: 'invalid_request' });
    }
    await StandIn.decide(req.params.id, decision, req.user, req.ip);
    await show(req, res);
  })
);

router.post(
  '/closed/:id/lift',
  route(async (req, res) => {
    if (!UUID.test(req.params.id)) return res.status(400).json({ error: 'which entry?', code: 'invalid_request' });
    await StandIn.lift(req.params.id, req.user, req.ip);
    await show(req, res);
  })
);

module.exports = router;
