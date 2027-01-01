/**
 * Services (ADR 0053): administrators name what runs on their devices and choose who may use it; everybody sees
 * their own and can ask for more.
 */
const express = require('express');
const router = express.Router();
const ServiceAccess = require('../services/ServiceAccess');
const OpenRequests = require('../services/OpenRequests');
const ServiceCheck = require('../services/ServiceCheck');
const ServiceWay = require('../services/ServiceWay');
const DoorPages = require('../services/DoorPages');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const DoorCertificates = require('../services/DoorCertificates');
const CertificateLists = require('../services/CertificateLists');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole, requireAdministrator, administers } = require('../middleware/rbac');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { logAuditEvent } = require('../utils/audit');
const {
  CHECKS,
  bad,
  checked,
  grantOf,
  grantsOf,
  grantState,
  hoursOf,
  minutesOf,
  newServiceOf,
  ownWords,
  requireZones,
  serviceState,
  textOf
} = require('../services/serviceFields');
const { sightOf } = require('../services/HiddenGroups');

router.use(authenticateToken);
router.use(resolveUserOrg);

const requireReader = requireOrgRole('owner', 'admin', 'network_admin', 'auditor');

const orgOf = (req) => req.user.organization_id || 'org-default';
const actorOf = (req) => ({
  actorId: req.user.id,
  sight: sightOf(req.user)
});

/** A route: what it answers, with the refusals of ServiceAccess as their own status and code. */
const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err.failures) {
      // Every assertion is judged; one about something hidden from the caller is not named (ADR 0098).
      const failures = await AclPolicyGuard.seenBy(err.failures, sightOf(req.user)).catch(() => []);
      return res.status(409).json({ error: 'policy_tests_failed', failures });
    }
    if (err.status && err.code) {
      const { message, code, networks, at } = err;
      // `at` is the place in a list.
      const more = { ...(networks && { networks }), ...(at !== undefined && { at }) };
      return res.status(err.status).json({ error: message, code, ...more });
    }
    next(err);
  }
};

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

const audit = (req, eventType, service, message, metadata) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: service.id,
    targetType: 'service',
    message,
    ipAddress: req.ip,
    metadata
  });

// --- Everybody ---------------------------------------------------------------

router.get(
  '/mine',
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await ServiceAccess.listFor(orgOf(req), req.user.id, administers(req.user)));
  })
);

// Something that is not in the list, in their own words. The record outlives the request, so it has the id alone.
const auditOpen = (req, eventType, request, message) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: request.id,
    targetType: 'request',
    message,
    ipAddress: req.ip,
    metadata: { request_id: request.id, ...(request.user_id && { user_id: request.user_id }) }
  });

router.get(
  '/open-requests/mine',
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ request: await OpenRequests.mine(orgOf(req), req.user.id) });
  })
);

router.post(
  '/open-requests',
  route(async (req, res) => {
    const { wanted: words, reason } = bodyOf(req);
    const wanted = ownWords(words, 'wanted');
    if (!/[\p{L}\p{N}]/u.test(wanted) || wanted.length > 100) {
      throw bad('wanted must be 1 to 100 characters, with a letter or a digit', 'invalid_wanted');
    }
    const asked = { wanted, reason: ownWords(reason, 'reason') };
    const request = await OpenRequests.ask(orgOf(req), req.user.id, asked);
    await auditOpen(req, 'SERVICE_ACCESS_ASKED', request, `${req.user.username} asked for something not listed`);
    res.status(201).json({ request });
  })
);

router.delete(
  '/open-requests/mine',
  route(async (req, res) => {
    const request = await OpenRequests.close(orgOf(req), { userId: req.user.id, status: 'withdrawn' });
    await auditOpen(req, 'SERVICE_ACCESS_ASK_WITHDRAWN', request, `${req.user.username} took back a request`);
    res.json({ status: 'withdrawn' });
  })
);

router.post(
  '/:id/requests',
  route(async (req, res) => {
    const body = bodyOf(req);
    const { service, request, grant } = await ServiceAccess.ask(orgOf(req), req.params.id, {
      userId: req.user.id,
      isAdministrator: administers(req.user),
      minutes: minutesOf(body.minutes, ServiceAccess.MAX_REQUEST_MINUTES),
      reason: textOf(body.reason, 'reason')
    });
    if (grant) {
      await audit(req, 'SERVICE_ACCESS_GRANTED', service, `${req.user.username} took the service ${service.name}`, {
        after: grantState(grant)
      });
      return res.status(201).json({ status: 'approved' });
    }
    await audit(req, 'SERVICE_ACCESS_ASKED', service, `${req.user.username} asked for the service ${service.name}`, {
      request_id: request.id,
      minutes: request.minutes
    });
    res.status(201).json({ id: request.id, status: 'pending' });
  })
);

router.delete(
  '/:id/requests',
  route(async (req, res) => {
    const { service, request } = await ServiceAccess.takeBack(orgOf(req), req.params.id, req.user.id);
    await audit(
      req,
      'SERVICE_ACCESS_ASK_WITHDRAWN',
      service,
      `${req.user.username} took back the request for the service ${service.name}`,
      { request_id: request.id }
    );
    res.json({ status: 'withdrawn' });
  })
);

// Why a service of theirs does not open (ADR 0079), and to tell an administrator. With a person, an administrator asks
// where the way of that person ends (ADR 0093).
router.post(
  '/:id/checks',
  (req, res, next) => (bodyOf(req).person === undefined ? next() : requireAdministrator(req, res, next)),
  route(async (req, res) => {
    const { person } = bodyOf(req);
    if (person === undefined) {
      return res.status(201).json(await ServiceCheck.start(orgOf(req), req.params.id, req.user.id));
    }
    if (typeof person !== 'string' || !person || person.length > 64 || /\p{Cc}/u.test(person)) {
      throw bad('person must be the id of a person');
    }
    res.set('Cache-Control', 'no-store');
    res.status(201).json(await ServiceCheck.startFor(orgOf(req), req.params.id, person, actorOf(req)));
  })
);

router.get(
  '/:id/checks/:check',
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const eyes = { administers: administers(req.user), sight: actorOf(req).sight };
    res.json(await ServiceCheck.read(orgOf(req), req.params.id, req.params.check, req.user.id, eyes));
  })
);

router.post(
  '/:id/checks/:check/wake',
  requireAdministrator,
  route(async (req, res) => {
    const service = await ServiceCheck.wake(orgOf(req), req.params.id, req.params.check, actorOf(req));
    await audit(req, 'SERVICE_WOKEN', service, `The computer of the service ${service.name} woken`);
    res.json({ ok: true });
  })
);

router.post(
  '/:id/checks/:check/tell',
  route(async (req, res) => {
    await ServiceCheck.tell(orgOf(req), req.params.id, req.params.check, req.user.id);
    res.json({ ok: true });
  })
);

// --- Whoever runs the network --------------------------------------------------

router.get(
  '/open-requests',
  requireReader,
  route(async (req, res) => {
    res.json({ requests: await OpenRequests.waiting(orgOf(req)) });
  })
);

// Before giving somebody anything: what of theirs would open it.
router.get(
  '/people/:person',
  requireAdministrator,
  route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await ServiceWay.personOf(orgOf(req), req.params.person, actorOf(req).sight));
  })
);

// A yes is an access to a service, which says so itself (`answers`).
router.post(
  '/open-requests/:request/deny',
  requireAdministrator,
  route(async (req, res) => {
    const request = await OpenRequests.close(orgOf(req), {
      id: req.params.request,
      status: 'denied',
      by: req.user.id
    });
    await auditOpen(req, 'SERVICE_ACCESS_DENIED', request, 'A request for something not listed was denied');
    res.json({ status: 'denied' });
  })
);

router.get(
  '/',
  requireReader,
  route(async (req, res) => {
    res.json({ services: await ServiceAccess.list(orgOf(req), actorOf(req)) });
  })
);

router.post(
  '/',
  requireAdministrator,
  route(async (req, res) => {
    const { fields, access } = newServiceOf(bodyOf(req));
    await requireZones(access.map((a) => a.hours));
    const service = await ServiceAccess.create(orgOf(req), fields, access, actorOf(req));
    await audit(req, 'SERVICE_CREATED', service, `Service ${service.name} created`, {
      after: serviceState(service),
      access
    });
    res.status(201).json({ service: serviceState(service) });
  })
);

router.delete(
  '/:id/troubles/:check',
  requireAdministrator,
  route(async (req, res) => {
    const seen = await ServiceAccess.visibleOf(orgOf(req), actorOf(req).sight);
    if (!seen.has(req.params.id)) throw Object.assign(bad('no such service', 'no_such_service'), { status: 404 });
    await ServiceCheck.settle(req.params.id, req.params.check);
    res.json({ ok: true });
  })
);

// The device whose door opens the pages over https (ADR 0064).
router.get(
  '/door',
  requireReader,
  route(async (req, res) => {
    res.json(await DoorPages.doorOf(orgOf(req), actorOf(req)));
  })
);

const doorPassword = requireOwnPassword({
  field: 'current_password',
  eventType: 'HTTPS_DOOR_REJECTED',
  what: 'Pages over https not changed',
  freshSignIn: true
});

router.put(
  '/door',
  requireAdministrator,
  // Closing it is never made harder.
  (req, res, next) => (bodyOf(req).node_id === null ? next() : doorPassword(req, res, next)),
  route(async (req, res) => {
    const { node_id: nodeId } = bodyOf(req);
    if (nodeId !== null && (typeof nodeId !== 'string' || !nodeId || nodeId.length > 64))
      throw bad('node_id is required');
    const before = await DoorPages.chooseDoor(orgOf(req), nodeId, actorOf(req));
    await logAuditEvent({
      eventType: 'HTTPS_DOOR_CHOSEN',
      organizationId: orgOf(req),
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: nodeId || before,
      targetType: 'node',
      message: nodeId
        ? 'A device opens the pages of the network over https'
        : 'No device opens pages over https any more',
      ipAddress: req.ip,
      metadata: { before, after: nodeId }
    });
    res.json(await DoorPages.doorOf(orgOf(req), actorOf(req)));
  })
);

// The certificate of the door (ADR 0066). Nothing outside is asked before an administrator turns it on.
const CERTIFICATE = '/door/certificate';
const auditCertificate = (req, eventType, message, metadata = {}) =>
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
    metadata
  });

router.get(
  CERTIFICATE,
  requireReader,
  route(async (req, res) => {
    res.json(await DoorCertificates.overview(orgOf(req)));
  })
);

// Asks the authority where its terms are, when somebody is about to agree to them.
router.get(
  `${CERTIFICATE}/terms`,
  requireAdministrator,
  route(async (req, res) => {
    try {
      res.json(await DoorCertificates.terms());
    } catch (err) {
      if (!err.code) throw err;
      throw Object.assign(err, { status: 502 });
    }
  })
);

router.post(
  CERTIFICATE,
  requireAdministrator,
  doorPassword,
  route(async (req, res) => {
    const { desec_token: token, agreed } = bodyOf(req);
    const { forgotten } = await DoorCertificates.start(orgOf(req), { token, agreed });
    const now = await DoorCertificates.overview(orgOf(req));
    await auditCertificate(
      req,
      'DOOR_CERTIFICATE_STARTED',
      `Certificates for ${now.name} are got from ${now.authority}`,
      {
        name: now.name,
        authority: now.authority
      }
    );
    res.status(201).json({ ...now, token_forgotten: forgotten });
  })
);

router.post(
  `${CERTIFICATE}/check`,
  requireAdministrator,
  // To accept records of others makes the protection weaker. A new look at the records needs no password.
  (req, res, next) => ((bodyOf(req).accept_others ?? null) === null ? next() : doorPassword(req, res, next)),
  route(async (req, res) => {
    const { accept_others: accept = null } = bodyOf(req);
    const readable = (r) => typeof r === 'string' && r.length <= 300;
    if (accept !== null && !(Array.isArray(accept) && accept.length <= 50 && accept.every(readable))) {
      throw bad('accept_others must be the records that are accepted');
    }
    const { accepted } = await DoorCertificates.check(orgOf(req), { accept });
    if (accepted) {
      await auditCertificate(
        req,
        'DOOR_CERTIFICATE_OTHERS',
        'Records that let others order certificates for the names of the network were accepted',
        { records: accepted }
      );
    }
    res.json(await DoorCertificates.overview(orgOf(req)));
  })
);

// The public lists of certificates (ADR 0070): whether they are looked at, and which of what was found somebody knows.
router.post(
  `${CERTIFICATE}/lists`,
  requireAdministrator,
  doorPassword,
  route(async (req, res) => {
    const { watch, known = [] } = bodyOf(req);
    if (watch !== undefined && typeof watch !== 'boolean') throw bad('watch must be true or false');
    if (!Array.isArray(known) || known.length > 50 || !known.every((key) => /^[0-9a-f]{64}$/.test(key))) {
      throw bad('known must be the keys of certificates that were found');
    }
    if (watch !== undefined && (await CertificateLists.watch(orgOf(req), watch))) {
      await auditCertificate(
        req,
        'DOOR_CERTIFICATE_LISTS',
        watch
          ? 'The public lists of certificates are looked at for the names of the network'
          : 'The public lists of certificates are not looked at any more',
        { watch }
      );
    }
    const accepted = known.length > 0 ? await CertificateLists.know(orgOf(req), known) : [];
    if (accepted.length > 0) {
      await auditCertificate(
        req,
        'DOOR_CERTIFICATE_KNOWN',
        'Certificates found in the public lists were said to be known',
        {
          certificates: accepted
        }
      );
    }
    res.json(await DoorCertificates.overview(orgOf(req)));
  })
);

router.delete(
  CERTIFICATE,
  requireAdministrator,
  route(async (req, res) => {
    const left = await DoorCertificates.stop(orgOf(req));
    await auditCertificate(req, 'DOOR_CERTIFICATE_STOPPED', 'Certificates for the pages are not got any more');
    res.json(left);
  })
);

// Whoever has the key is taken for the program from then on.
router.put(
  '/:id/page-keys',
  requireAdministrator,
  doorPassword,
  route(async (req, res) => {
    const keys = DoorPages.parseKeys(bodyOf(req).keys);
    const { before, after } = await ServiceAccess.setPageKeys(orgOf(req), req.params.id, keys, actorOf(req));
    await audit(req, 'SERVICE_PAGE_KEY_ACCEPTED', after, `Key of the page ${after.name} accepted`, {
      before: before.page_keys,
      after: keys
    });
    res.json({ service: serviceState(after) });
  })
);

router.put(
  '/:id',
  requireAdministrator,
  route(async (req, res) => {
    const body = bodyOf(req);
    const fields = checked(
      body,
      Object.keys(CHECKS).filter((field) => body[field] !== undefined)
    );
    const { before, after } = await ServiceAccess.update(orgOf(req), req.params.id, fields, actorOf(req));
    await audit(req, 'SERVICE_UPDATED', after, `Service ${after.name} updated`, {
      before: serviceState(before),
      after: serviceState(after)
    });
    res.json({ service: serviceState(after) });
  })
);

router.delete(
  '/:id',
  requireAdministrator,
  route(async (req, res) => {
    const service = await ServiceAccess.remove(orgOf(req), req.params.id, actorOf(req));
    await audit(req, 'SERVICE_DELETED', service, `Service ${service.name} deleted`, { before: serviceState(service) });
    res.json({ deleted: service.id });
  })
);

router.post(
  '/:id/access',
  requireAdministrator,
  route(async (req, res) => {
    // One, or several at once as a list.
    const body = bodyOf(req);
    const several = Array.isArray(body.access);
    if (several && (body.access.length === 0 || body.access.length > ServiceAccess.MAX_GRANTS)) {
      throw bad(`access must be a list of 1 to ${ServiceAccess.MAX_GRANTS}`);
    }
    const wanted = several ? grantsOf(body.access) : [grantOf(body)];
    await requireZones(wanted.map((one) => one.hours));
    const { service, grants } = await ServiceAccess.grantAll(orgOf(req), req.params.id, wanted, actorOf(req));
    for (const grant of grants) {
      await audit(req, 'SERVICE_ACCESS_GRANTED', service, `Access to the service ${service.name} given`, {
        after: grantState(grant)
      });
    }
    res.status(201).json({ access: several ? grants.map(grantState) : grantState(grants[0]) });
  })
);

router.delete(
  '/:id/access/:accessId',
  requireAdministrator,
  route(async (req, res) => {
    const { service, grant, still } = await ServiceAccess.withdraw(
      orgOf(req),
      req.params.id,
      req.params.accessId,
      actorOf(req)
    );
    await audit(req, 'SERVICE_ACCESS_WITHDRAWN', service, `Access to the service ${service.name} withdrawn`, {
      before: grantState(grant)
    });
    // The groups that still let the same person or device in.
    res.json({ deleted: grant.id, ...(still.length > 0 && { still_in: still }) });
  })
);

// The devices of one home that can carry its network: one does, and another takes over when it is gone.
for (const add of [true, false]) {
  router[add ? 'post' : 'delete'](
    add ? '/:id/devices' : '/:id/devices/:nodeId',
    requireAdministrator,
    route(async (req, res) => {
      const nodeId = add ? bodyOf(req).node_id : req.params.nodeId;
      if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 64) throw bad('node_id is required');
      const { sight } = actorOf(req);
      const service = await ServiceAccess.changeCarrier(orgOf(req), req.params.id, nodeId, { add, sight });
      await audit(
        req,
        'SERVICE_UPDATED',
        service,
        `A device of the home network ${service.name} ${add ? 'added' : 'removed'}`,
        { [add ? 'added' : 'removed']: nodeId }
      );
      res.status(add ? 201 : 200).json({ node_id: nodeId });
    })
  );
}

router.post(
  '/requests/:requestId/:answer(approve|deny)',
  requireAdministrator,
  route(async (req, res) => {
    const approve = req.params.answer === 'approve';
    const { minutes: stated } = bodyOf(req);
    const minutes = stated === undefined ? undefined : minutesOf(stated, ServiceAccess.MAX_MINUTES, { endless: true });
    const hours = approve ? hoursOf(bodyOf(req)) : null;
    await requireZones([hours]);
    const decided = await ServiceAccess.decide(
      orgOf(req),
      req.params.requestId,
      { approve, minutes, hours },
      actorOf(req)
    );
    await audit(
      req,
      approve ? 'SERVICE_ACCESS_GRANTED' : 'SERVICE_ACCESS_DENIED',
      decided.service,
      `Request for the service ${decided.service.name} ${approve ? 'approved' : 'denied'}`,
      {
        request_id: decided.request.id,
        user_id: decided.request.user_id,
        after: decided.grant && grantState(decided.grant)
      }
    );
    res.json({ status: approve ? 'approved' : 'denied' });
  })
);

module.exports = router;
