/** Management keys and what they prepared (ADR 0108), for who runs the organisation. */
const express = require('express');
const router = express.Router();
const ManageKeys = require('../services/ManageKeys');
const ManagePlans = require('../services/ManagePlans');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { manageCodeLimiter } = require('../middleware/rateLimit');
const { resolveUserOrg, requireAdministrator } = require('../middleware/rbac');
const { bad } = require('../services/serviceFields');
const { looksLikeOurs } = require('../utils/productNames');
const { parseDeviceName } = require('../utils/deviceName');

router.use(authenticateToken, resolveUserOrg, requireAdministrator);

const orgOf = (req) => req.user.organization_id || 'org-default';
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

const route = (handler) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch (err) {
    const refusal = await ManagePlans.refusalOf(err);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    next(err);
  }
};

function wantedOf({ name: typed, can, days = ManageKeys.DEFAULT_DAYS, code, fingerprint }) {
  const name = parseDeviceName(typed);
  // It stands before a question whether to do something: it must not read as if we asked.
  if (!name || looksLikeOurs(name)) {
    throw bad('name must be 1 to 64 visible characters, and not the name of one of our products', 'invalid_name');
  }
  const areas = can && typeof can === 'object' && !Array.isArray(can) ? Object.entries(can) : [];
  if (
    areas.length === 0 ||
    areas.some(([area, how]) => !Object.hasOwn(ManageKeys.AREAS, area) || !ManageKeys.AREAS[area].includes(how))
  ) {
    throw bad(`can must say read or write for at least one of ${Object.keys(ManageKeys.AREAS).join(', ')}`);
  }
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > ManageKeys.MAX_DAYS)) {
    throw bad(`days must be between 1 and ${ManageKeys.MAX_DAYS}, or null for no end`);
  }
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) throw bad('fingerprint is needed');
  return { name, can: Object.fromEntries(areas), days, code, fingerprint };
}

router.get(
  '/',
  route(async (req, res) => {
    res.json({ keys: await ManageKeys.list(orgOf(req)) });
  })
);

/** Which program a code is of, with the four words to compare. */
router.post(
  '/look',
  manageCodeLimiter,
  route(async (req, res) => {
    res.json({ program: await ManageKeys.look(bodyOf(req).code) });
  })
);

/** Looked at before the password is asked for: a wrong name must not cost a try. */
const readWanted = route(async (req) => {
  req.wantedKey = wantedOf(bodyOf(req));
});

router.post(
  '/',
  (req, res, next) => readWanted(req, res, next).then(() => req.wantedKey && next()),
  requireOwnPassword({
    field: 'current_password',
    eventType: 'MANAGE_KEY_REJECTED',
    what: 'Management API key not made',
    severity: 'warn',
    freshSignIn: true
  }),
  route(async (req, res) => {
    const key = await ManageKeys.create(orgOf(req), req.wantedKey, req.user, {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      sessionId: req.sessionAuthority?.sessionId,
      ipAddress: req.ip
    });
    res.status(201).json({ key });
  })
);

router.get(
  '/plans',
  route(async (req, res) => {
    res.json({ plans: await ManagePlans.waiting(orgOf(req)) });
  })
);

router.post(
  '/plans/:id/approve',
  route(async (req, res) => {
    const { mark } = bodyOf(req);
    if (typeof mark !== 'string') throw bad('mark is needed: that of what the page shows');
    res.json(await ManagePlans.approve(orgOf(req), req.params.id, mark, req.user, { ipAddress: req.ip }));
  })
);

router.post(
  '/plans/:id/reject',
  route(async (req, res) => {
    const { revoke = false } = bodyOf(req);
    if (typeof revoke !== 'boolean') throw bad('revoke must be true or false');
    await ManagePlans.reject(orgOf(req), req.params.id, req.user, { revoke, ipAddress: req.ip });
    res.json({ rejected: req.params.id });
  })
);

router.post(
  '/:id/keep',
  route(async (req, res) => {
    await ManageKeys.keep(orgOf(req), req.params.id);
    res.json({ kept: req.params.id });
  })
);

router.delete(
  '/:id',
  route(async (req, res) => {
    const ended = await ManageKeys.end(orgOf(req), req.params.id, req.user, { ipAddress: req.ip });
    res.json({ ended: ended.id });
  })
);

module.exports = router;
