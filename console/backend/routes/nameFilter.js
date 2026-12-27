/** The filter for names of trackers and dangerous sites (ADR 0072): who runs the network chooses, for each gateway or exit. */
const express = require('express');
const router = express.Router();
const NameFilter = require('../services/NameFilter');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole, requireAdministrator } = require('../middleware/rbac');
const { logAuditEvent } = require('../utils/audit');
const { sightOf } = require('../services/HiddenGroups');

router.use(authenticateToken);
router.use(resolveUserOrg);

const orgOf = (req) => req.user.organization_id || 'org-default';
const actorOf = (req) => ({ sight: sightOf(req.user) });

const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
    res.json(await NameFilter.overview(orgOf(req), actorOf(req)));
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};

const audit = (req, eventType, message, metadata, target = {}) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: orgOf(req),
    targetType: 'organization',
    message,
    ipAddress: req.ip,
    metadata,
    ...target
  });

router.get(
  '/',
  requireOrgRole('owner', 'admin', 'network_admin', 'auditor'),
  route(async () => {})
);

// Anybody signed in, about their own devices.
router.get('/mine', async (req, res, next) => {
  try {
    res.json(await NameFilter.seenBy(orgOf(req), req.user.id));
  } catch (err) {
    next(err);
  }
});

// The lists and the exceptions, for every device of the organisation that uses them.
router.put(
  '/',
  requireAdministrator,
  route(async (req) => {
    const { lists, exceptions } = req.body || {};
    const now = await NameFilter.settle(orgOf(req), { lists, exceptions });
    await audit(
      req,
      'NAME_FILTER_CHANGED',
      'The lists of names that are not answered, or their exceptions, changed',
      now
    );
  })
);

router.put(
  '/devices/:id',
  requireAdministrator,
  route(async (req) => {
    const { mode, resolver } = req.body || {};
    const { device, resolver: at } = await NameFilter.choose(
      orgOf(req),
      req.params.id,
      { mode, resolver },
      actorOf(req)
    );
    const now = { none: 'filters no names', lists: 'filters names with lists', own: `asks the filter at ${at}` }[mode];
    await audit(
      req,
      'NAME_FILTER_CHOSEN',
      `${device.name} ${now}`,
      { before: { mode: device.mode, resolver: device.resolver }, after: { mode, resolver: at } },
      { targetId: device.id, targetType: 'node' }
    );
  })
);

module.exports = router;
