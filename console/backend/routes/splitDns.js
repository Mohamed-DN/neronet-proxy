/** Split DNS (ADR 0105): the names that a gateway or an exit asks of a resolver in its own home, chosen by who runs the network. */
const express = require('express');
const router = express.Router();
const SplitDns = require('../services/SplitDns');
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
    res.json(await SplitDns.overview(orgOf(req), actorOf(req)));
  } catch (err) {
    if (err.status && err.code) {
      return res.status(err.status).json({ error: err.message, code: err.code, domain: err.domain });
    }
    next(err);
  }
};

router.get(
  '/',
  requireOrgRole('owner', 'admin', 'network_admin', 'auditor'),
  route(async () => {})
);

router.put(
  '/devices/:id',
  requireAdministrator,
  route(async (req) => {
    const { domains, resolver } = req.body || {};
    const { device, now } = await SplitDns.choose(orgOf(req), req.params.id, { domains, resolver }, actorOf(req));
    await logAuditEvent({
      eventType: 'SPLIT_DNS_CHANGED',
      organizationId: orgOf(req),
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: device.id,
      targetType: 'node',
      message: now
        ? `${device.name} asks ${now.resolver} for the names under ${now.domains.join(', ')}`
        : `${device.name} asks no resolver of its home any more`,
      ipAddress: req.ip,
      metadata: { before: { domains: device.domains, resolver: device.resolver }, after: now }
    });
  })
);

module.exports = router;
