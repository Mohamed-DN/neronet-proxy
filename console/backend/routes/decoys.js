/** Decoys (ADR 0055): administrators place them, look at who tried one, and say which devices do so on purpose. */
const express = require('express');
const router = express.Router();
const DecoyService = require('../services/DecoyService');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole, requireAdministrator } = require('../middleware/rbac');
const { logAuditEvent } = require('../utils/audit');
const { sightOf } = require('../services/HiddenGroups');

router.use(authenticateToken);
router.use(resolveUserOrg);

const requireReader = requireOrgRole('owner', 'admin', 'network_admin', 'auditor');

const orgOf = (req) => req.user.organization_id || 'org-default';
const actorOf = (req) => ({
  actorId: req.user.id,
  sight: sightOf(req.user)
});
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });

const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};

const audit = (req, eventType, nodeId, message, metadata) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: nodeId,
    targetType: 'node',
    message,
    ipAddress: req.ip,
    metadata
  });

router.get(
  '/',
  requireReader,
  route(async (req, res) => {
    res.json(await DecoyService.list(orgOf(req), actorOf(req)));
  })
);

router.post(
  '/',
  requireAdministrator,
  route(async (req, res) => {
    const { node_id: nodeId, kind, port: stated } = bodyOf(req);
    if (typeof nodeId !== 'string' || !nodeId) throw bad('node_id is required');
    if (!Object.hasOwn(DecoyService.PORT_OF, kind)) {
      throw bad(`kind must be one of ${Object.keys(DecoyService.PORT_OF).join(', ')}`);
    }
    const port = stated ?? DecoyService.PORT_OF[kind];
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw bad('port must be a whole number from 1 to 65535', 'invalid_port');
    }
    if (port >= DecoyService.FIRST_PASSING_PORT) {
      throw bad('ports from 32768 are used for the connections a device opens itself', 'port_in_passing');
    }
    const decoy = await DecoyService.create(orgOf(req), { node_id: nodeId, kind, port }, actorOf(req));
    await audit(req, 'DECOY_PLACED', nodeId, `Decoy placed on ${decoy.device_name}, port ${port}`, {
      decoy_id: decoy.id,
      kind,
      port
    });
    res.status(201).json({ decoy: { id: decoy.id, node_id: nodeId, kind, port, state: decoy.state } });
  })
);

router.delete(
  '/:id',
  requireAdministrator,
  route(async (req, res) => {
    const decoy = await DecoyService.remove(orgOf(req), req.params.id, actorOf(req));
    await audit(req, 'DECOY_REMOVED', decoy.node_id, `Decoy removed from ${decoy.device_name}, port ${decoy.port}`, {
      decoy_id: decoy.id,
      kind: decoy.kind,
      port: decoy.port
    });
    res.json({ deleted: decoy.id });
  })
);

router.post(
  '/touches/:id/review',
  requireAdministrator,
  route(async (req, res) => {
    const { expected = false } = bodyOf(req);
    if (typeof expected !== 'boolean') throw bad('expected must be true or false');
    const touch = await DecoyService.review(orgOf(req), req.params.id, { expected }, actorOf(req));
    const who = touch.source_name || touch.source_address;
    await audit(
      req,
      'DECOY_REVIEWED',
      touch.source_node_id,
      expected
        ? `${who} tries decoys on purpose: nothing more is kept about it`
        : `The attempt of ${who} on ${touch.device_name}, port ${touch.port}, was looked at`,
      { touch_id: touch.id, decoy_id: touch.decoy_id, decoy_node_id: touch.device_id, expected }
    );
    res.json({ reviewed: touch.id });
  })
);

router.delete(
  '/expected/:nodeId',
  requireAdministrator,
  route(async (req, res) => {
    const device = await DecoyService.watchAgain(orgOf(req), req.params.nodeId, actorOf(req));
    await audit(req, 'DECOY_WATCHED_AGAIN', device.id, `Attempts of ${device.name} on decoys are kept again`, {});
    res.json({ watched: device.id });
  })
);

module.exports = router;
