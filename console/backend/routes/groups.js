/**
 * Groups of people and devices (ADR 0082). Whoever reads rules reads them, and whoever may write rules writes them: a
 * change of a group is a change of every rule and service that names it.
 */
const express = require('express');
const router = express.Router();
const AccessGroups = require('../services/AccessGroups');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole, requireAdministrator } = require('../middleware/rbac');
const { parseDeviceName } = require('../utils/deviceName');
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
      return res.status(err.status).json({ error: err.message, code: err.code, ...(err.uses && { uses: err.uses }) });
    }
    next(err);
  }
};

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

function fieldsOf(body) {
  const out = {};
  if (body.name !== undefined) {
    out.name = parseDeviceName(body.name);
    if (!out.name) throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > 300 || /\p{Cc}/u.test(body.description)) {
      throw bad('description must be at most 300 characters on one line');
    }
    out.description = body.description.trim();
  }
  return out;
}

const idOf = (value) => typeof value === 'string' && value.length > 0 && value.length <= 64 && !value.includes('\0');

/** Each member is one person or one device. */
function membersOf(value) {
  if (!Array.isArray(value) || value.length > AccessGroups.MAX_MEMBERS) {
    throw bad(`members must be a list of at most ${AccessGroups.MAX_MEMBERS}`);
  }
  return value.map((member) => {
    const { user_id: userId, node_id: nodeId } = member && typeof member === 'object' ? member : {};
    if (idOf(userId) && nodeId === undefined) return { user_id: userId };
    if (idOf(nodeId) && userId === undefined) return { node_id: nodeId };
    throw bad('a member is one user_id or one node_id');
  });
}

const audit = (req, eventType, group, message, metadata) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: group.id,
    targetType: 'access_group',
    message,
    ipAddress: req.ip,
    metadata
  });

const stateOf = ({ id, name, description }) => ({ id, name, description });
/** Who reads the trail may not know of a hidden device. That the group was changed is said, and not by which one. */
const seenIn = (members) =>
  members
    .filter((m) => !m.hidden)
    .map(({ name, user_id: userId, node_id: nodeId }) => ({
      name,
      ...(userId ? { user_id: userId } : { node_id: nodeId })
    }));

router.get(
  '/',
  requireReader,
  route(async (req, res) => {
    res.json({ groups: await AccessGroups.list(orgOf(req), actorOf(req)) });
  })
);

router.post(
  '/',
  requireAdministrator,
  route(async (req, res) => {
    const body = bodyOf(req);
    const fields = { description: '', ...fieldsOf({ ...body, name: body.name ?? null }) };
    const members = membersOf(body.members ?? []);
    const { group, added } = await AccessGroups.create(orgOf(req), { ...fields, members }, actorOf(req));
    await audit(req, 'ACCESS_GROUP_CREATED', group, `Group ${group.name} created`, {
      after: stateOf(group),
      members: seenIn(added)
    });
    res.status(201).json({ group: stateOf(group) });
  })
);

router.put(
  '/:id',
  requireAdministrator,
  route(async (req, res) => {
    const { before, after } = await AccessGroups.rename(orgOf(req), req.params.id, fieldsOf(bodyOf(req)));
    await audit(req, 'ACCESS_GROUP_UPDATED', after, `Group ${after.name} updated`, {
      before: stateOf(before),
      after: stateOf(after)
    });
    res.json({ group: stateOf(after) });
  })
);

router.delete(
  '/:id',
  requireAdministrator,
  route(async (req, res) => {
    const group = await AccessGroups.remove(orgOf(req), req.params.id, actorOf(req));
    await audit(req, 'ACCESS_GROUP_DELETED', group, `Group ${group.name} deleted`, { before: stateOf(group) });
    res.json({ deleted: group.id });
  })
);

router.post(
  '/:id/members',
  requireAdministrator,
  route(async (req, res) => {
    const members = membersOf(bodyOf(req).members);
    if (members.length === 0) throw bad('members is empty');
    const { group, added } = await AccessGroups.addMembers(orgOf(req), req.params.id, members, actorOf(req));
    if (added.length > 0) {
      const names = seenIn(added);
      await audit(
        req,
        'ACCESS_GROUP_MEMBERS_ADDED',
        group,
        names.length > 0
          ? `${names.map((m) => m.name).join(', ')} put in the group ${group.name}`
          : `Group ${group.name} changed`,
        { members: names }
      );
    }
    res.status(201).json({ added: added.length });
  })
);

router.delete(
  '/:id/members/:member',
  requireAdministrator,
  route(async (req, res) => {
    const { group, removed } = await AccessGroups.removeMember(
      orgOf(req),
      req.params.id,
      req.params.member,
      actorOf(req)
    );
    await audit(
      req,
      'ACCESS_GROUP_MEMBER_REMOVED',
      group,
      removed.hidden ? `Group ${group.name} changed` : `${removed.name} taken out of the group ${group.name}`,
      { members: seenIn([removed]) }
    );
    res.json({ removed: removed.id });
  })
);

// What a change of the members would open and close, by device. Writes nothing.
router.post(
  '/:id/preview',
  requireAdministrator,
  route(async (req, res) => {
    const body = bodyOf(req);
    const members = membersOf(body.add ?? []);
    if ((body.remove ?? null) !== null && !idOf(body.remove)) throw bad('remove must be the id of a member');
    if (members.length === 0 && !body.remove) throw bad('give add or remove');
    const answer = await AccessGroups.preview(
      orgOf(req),
      req.params.id,
      { add: members, remove: body.remove },
      actorOf(req),
      { cancelled: () => res.destroyed }
    );
    if (answer) res.json(answer);
  })
);

module.exports = router;
