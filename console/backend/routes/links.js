/** Links (ADR 0092): administrators choose the device that takes visitors from the Internet, and open single pages to them. */
const express = require('express');
const router = express.Router();
const Links = require('../services/Links');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireAdministrator } = require('../middleware/rbac');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { sightOf } = require('../services/HiddenGroups');
const AclPolicyGuard = require('../services/AclPolicyGuard');

router.use(authenticateToken);
router.use(resolveUserOrg);
router.use(requireAdministrator);

const orgOf = (req) => req.user.organization_id || 'org-default';
const actorOf = (req) => ({
  user: req.user,
  organizationIdAtIssue: req.sessionAuthority.organizationIdAtIssue,
  sight: sightOf(req.user),
  ipAddress: req.ip
});

const bad = (message, code = 'invalid_request') => Object.assign(new Error(message), { status: 400, code });

const route = (handler) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch (err) {
    if (err.failures) {
      const failures = await AclPolicyGuard.seenBy(err.failures, sightOf(req.user)).catch(() => []);
      return res.status(409).json({ error: 'policy_tests_failed', failures });
    }
    if (err.status && err.code) {
      const { message: error, code, why, problem } = err;
      return res.status(err.status).json({ error, code, ...(why && { why }), ...(problem && { problem }) });
    }
    next(err);
  }
};

// What it opens is open to the whole Internet, so a session alone is not enough.
const password = requireOwnPassword({
  field: 'password',
  eventType: 'LINK_REJECTED',
  what: 'Links from the Internet not changed',
  freshSignIn: true
});

const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\0');

function wantedOf(body) {
  const { service_id: serviceId, secret_sha256: secretSha256, minutes } = body || {};
  if (!isId(serviceId)) throw bad('service_id must name a service');
  if (typeof secretSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(secretSha256)) {
    throw bad('secret_sha256 must be 64 hexadecimal digits in small letters', 'invalid_secret');
  }
  const { MIN_MINUTES, MAX_MINUTES } = Links;
  if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    throw bad(`minutes must be a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}`, 'invalid_minutes');
  }
  return { serviceId, secretSha256, minutes };
}

router.get(
  '/',
  route(async (req, res) => res.json(await Links.list(orgOf(req), actorOf(req))))
);
router.post(
  '/',
  password,
  route(async (req, res) => res.status(201).json(await Links.create(orgOf(req), wantedOf(req.body), actorOf(req))))
);
router.put(
  '/entrance',
  password,
  route(async (req, res) => {
    const nodeId = req.body?.node_id;
    if (nodeId !== null && !isId(nodeId)) throw bad('node_id must name a device, or be null');
    await Links.chooseEntrance(orgOf(req), nodeId, actorOf(req));
    res.json(await Links.list(orgOf(req), actorOf(req)));
  })
);
// Without the password: closing is never made harder.
router.delete(
  '/:id',
  route(async (req, res) => {
    if (!isId(req.params.id)) throw bad('no such link');
    await Links.takeBack(orgOf(req), req.params.id, actorOf(req));
    res.status(204).end();
  })
);

module.exports = router;
