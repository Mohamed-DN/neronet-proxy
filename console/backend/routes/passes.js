/** Passes (ADR 0090): administrators let a visitor's device reach a few services until a time, and take that back. */
const express = require('express');
const router = express.Router();
const Passes = require('../services/Passes');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { isKey, clashOf } = require('../services/ProfileDevices');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireAdministrator } = require('../middleware/rbac');
const { parseDeviceName } = require('../utils/deviceName');
const { sightOf } = require('../services/HiddenGroups');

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
      // Every assertion is judged; one about something hidden from the caller is not named (ADR 0098).
      const failures = await AclPolicyGuard.seenBy(err.failures, sightOf(req.user)).catch(() => []);
      return res.status(409).json({ error: 'policy_tests_failed', failures });
    }
    if (err.status && err.code) {
      const { message: error, code, service } = err;
      return res.status(err.status).json({ error, code, ...(service && { service }) });
    }
    const clash = clashOf(err);
    if (clash) return res.status(clash.status).json(clash.body);
    next(err);
  }
};

function minutesOf(body) {
  const { MIN_MINUTES, MAX_MINUTES } = Passes;
  const minutes = body?.minutes;
  if (Number.isInteger(minutes) && minutes >= MIN_MINUTES && minutes <= MAX_MINUTES) return minutes;
  throw bad(`minutes must be a whole number from ${MIN_MINUTES} to ${MAX_MINUTES}`, 'invalid_minutes');
}

function wantedOf(body) {
  const { name, public_key, preshared_key, service_ids: ids, gateway_node_id: gatewayId } = body || {};
  // As it stands in the name of the tunnel and of the file, like that of every device added here.
  const label = parseDeviceName(name, { symbolsOnly: true });
  if (!label) throw bad('name must be 1 to 64 visible characters', 'invalid_name');
  if (!isKey(public_key)) throw bad('public_key must be a 32-byte base64 key', 'invalid_key');
  if (!isKey(preshared_key)) throw bad('preshared_key must be a 32-byte base64 key', 'invalid_key');
  const listed = Array.isArray(ids) && ids.length >= 1 && ids.length <= Passes.MAX_SERVICES;
  if (!listed || !ids.every((id) => typeof id === 'string' && id.length <= 64 && !id.includes('\0'))) {
    throw bad(`service_ids must name 1 to ${Passes.MAX_SERVICES} services`);
  }
  if (gatewayId !== undefined && gatewayId !== null && typeof gatewayId !== 'string') {
    throw bad('gateway_node_id must be the id of a gateway');
  }
  return {
    name: label,
    publicKey: public_key,
    presharedKey: preshared_key,
    serviceIds: ids,
    minutes: minutesOf(body),
    gatewayId
  };
}

router.get(
  '/',
  route(async (req, res) => res.json(await Passes.list(orgOf(req), actorOf(req))))
);
router.post(
  '/',
  route(async (req, res) => res.status(201).json(await Passes.create(orgOf(req), wantedOf(req.body), actorOf(req))))
);
router.put(
  '/:id/end',
  route(async (req, res) =>
    res.json({ pass: await Passes.setEnd(orgOf(req), req.params.id, minutesOf(req.body), actorOf(req)) })
  )
);
router.delete(
  '/:id',
  route(async (req, res) => {
    await Passes.takeBack(orgOf(req), req.params.id, actorOf(req));
    res.status(204).end();
  })
);

module.exports = router;
