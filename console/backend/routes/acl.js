const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const AclImpact = require('../services/AclImpact');
const OwnDevices = require('../services/OwnDevices');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireOrgRole, requireAdministrator } = require('../middleware/rbac');
const { logAuditEvent } = require('../utils/audit');
const { isPostgres, getPgPool, transaction } = require('../db/index');

// The policy and its tests describe the organisation's network (CIDRs, ports, descriptions):
// the console shows them to the people who run or audit it, not to every member. A member
// still reads the compiled policy of a node of their own (/compiled/:nodeId).
const requirePolicyReader = requireOrgRole('owner', 'admin', 'network_admin', 'auditor');

router.use(authenticateToken);
router.use(resolveUserOrg);

// Rules are scoped to an organisation, or to the platform when organization_id is null.
// The platform super-admin sees and manages all of them; anyone else sees the rules
// that apply to their organisation and manages only its own.
const isSuperAdmin = (req) => req.user.role === 'super-admin';
const orgOf = (req) => req.user.organization_id || 'org-default';

/**
 * The organisation a new rule belongs to; null is every organisation. Only the platform
 * super-admin may name one, and one who names none gets their own: a rule for the whole
 * platform is written on purpose (organization_id: null), not by leaving a field out.
 */
async function ruleOrganization(req, rule) {
  if (!isSuperAdmin(req) || !rule || rule.organization_id === undefined) return orgOf(req);
  const named = rule.organization_id;
  if (named === null) return null;
  if (typeof named === 'string' && !named.includes('\0')) {
    const known = await getPgPool().query('SELECT id FROM organizations WHERE id = $1', [named]);
    if (known.rows.length > 0) return named;
  }
  throw Object.assign(new Error('organization_id must be the id of an organisation, or null for every one'), {
    status: 400
  });
}

/** The one organisation of several rules that are saved together. */
async function rulesOrganization(req, rules) {
  const named = new Set(rules.map((rule) => rule?.organization_id));
  const owners = new Set();
  for (const organization_id of named) owners.add(await ruleOrganization(req, { organization_id }));
  if (owners.size > 1) {
    throw Object.assign(new Error('all the rules must belong to one organisation'), { status: 400 });
  }
  return [...owners][0];
}

// Open means every peer is permitted: no rule applies and the default policy is open.
async function policyIsOpen(req, rules) {
  if (rules.some((rule) => !rule.service_id && !rule.own && !rule.pass)) return false;
  if (!isPostgres()) return true;
  const orgRes = await getPgPool().query('SELECT default_policy FROM organizations WHERE id = $1', [orgOf(req)]);
  return orgRes.rows.length > 0 && orgRes.rows[0].default_policy === 'open';
}

const accessTierOf = (req) => req.user.compartment_access || req.user.access_tier || 'standard';
// Enrolled nodes inherit the default compartment while compartment_id is empty. Its
// visibility follows the same effective compartment the data plane uses.
const EFFECTIVE_COMPARTMENT = "COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))";

// Organisation roles that read every node of the organisation. A member reads their own.
const READ_ALL_ROLES = new Set(['owner', 'admin', 'network_admin', 'auditor']);

/**
 * The node the caller may read the policy of, or null: unknown, in another
 * organisation, in a hidden compartment below the root tier, or somebody else's when
 * the caller is a plain member. All four read as "no such node", as they do on
 * /api/nodes, so the answer does not say which one it was.
 */
async function readableNode(req, nodeId, { adminView = false } = {}) {
  const res = await getPgPool().query(
    `SELECT n.id, n.user_id, COALESCE(n.organization_id, 'org-default') AS organization_id,
            COALESCE(c.is_hidden, FALSE) AS is_hidden
       FROM nodes n LEFT JOIN compartments c ON c.id = ${EFFECTIVE_COMPARTMENT}
      WHERE n.id = $1`,
    [nodeId]
  );
  const node = res.rows[0];
  if (!node) return null;
  if (node.is_hidden && accessTierOf(req) !== 'root') return null;
  if (isSuperAdmin(req)) return node;
  if (node.organization_id !== orgOf(req)) return null;
  // adminView: the caller already passed the ACL administration check.
  if (adminView || READ_ALL_ROLES.has(req.user.org_role)) return node;
  return node.user_id === req.user.id ? node : null;
}

/**
 * A compiled policy names its peers by address. Below the root tier a hidden node is
 * not a peer anyone can see, so its entries are left out: a visible node peered with a
 * hidden compartment would otherwise give the hidden node's address away.
 */
async function withoutHiddenPeers(req, policy) {
  if (!policy || accessTierOf(req) === 'root') return policy;
  const res = await getPgPool().query(
    `SELECT n.overlay_ipv4 FROM nodes n JOIN compartments c ON c.id = ${EFFECTIVE_COMPARTMENT}
      WHERE c.is_hidden = TRUE AND COALESCE(n.organization_id, 'org-default') = $1`,
    [policy.organization_id || (await AclEngine.nodeOrganization(policy.node_id))]
  );
  const hidden = new Set(res.rows.map((r) => String(r.overlay_ipv4)));
  if (hidden.size === 0) return policy;
  const keep = (entry) => !hidden.has(String(entry.allowed_peer_vip));
  return {
    ...policy,
    inbound_rules: policy.inbound_rules.filter(keep),
    outbound_rules: policy.outbound_rules.filter(keep)
  };
}

// A save refused by the policy guard (ADR 0028): the failing assertions, and nothing written.
function refusedByPolicyTests(res, err) {
  if (!err || !err.failures) return false;
  res.status(409).json({ error: 'policy_tests_failed', failures: err.failures });
  return true;
}

function invalidCidr(rule) {
  for (const key of ['source_cidr', 'destination_cidr']) {
    if (rule[key] !== undefined && !AclEngine.parseCidr(rule[key])) return `invalid CIDR: ${rule[key]}`;
  }
  return null;
}

const LAST_ORDER = 65535;

/** What is wrong with the order number a request states. Zero is refused: it was judged as "not stated" but stored as zero. */
function invalidPriority({ priority }) {
  if (priority === undefined || priority === null) return null;
  const order = Number(priority);
  if (Number.isInteger(order) && order >= 1 && order <= LAST_ORDER) return null;
  return { error: `priority must be a whole number from 1 to ${LAST_ORDER}`, code: 'invalid_priority' };
}

const TEXT_FIELDS = [
  'id',
  'source_cidr',
  'destination_cidr',
  'source_group_id',
  'destination_group_id',
  'protocol',
  'action',
  'description'
];
const ENDS = ['source', 'destination'];

/** An end that a request gives twice: whichever was taken, somebody would read the other. */
function twoAtOneEnd(rule) {
  const end = ENDS.find((name) => rule[`${name}_group_id`] && (rule[`${name}_cidr`] ?? null) !== null);
  return end ? { error: `give ${end}_cidr or ${end}_group_id, not both`, code: 'range_and_group' } : null;
}

/** The ranges a rule names, without the ends that are groups. */
const rangesOf = (rule) =>
  Object.fromEntries(
    ENDS.filter((end) => !rule[`${end}_group_id`]).map((end) => [`${end}_cidr`, rule[`${end}_cidr`] || '0.0.0.0/0'])
  );

/** A text field that holds something else, or a NUL, which the database cannot store. */
function invalidText(rule) {
  const wrong = TEXT_FIELDS.find(
    (key) =>
      rule[key] !== undefined && rule[key] !== null && (typeof rule[key] !== 'string' || rule[key].includes('\0'))
  );
  return wrong ? { error: `${wrong} must be text` } : null;
}

/** Why a rule in a request cannot be stored, as the body of a 400, or null when it can. */
function invalidRule(rule) {
  // Every field has a default, so anything that is not a rule would become one that allows everything.
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return { error: 'a rule must be an object' };
  const text = invalidText(rule) || twoAtOneEnd(rule);
  if (text) return text;
  const cidr = invalidCidr(rangesOf(rule));
  if (cidr) return { error: cidr };
  const order = invalidPriority(rule);
  if (order) return order;
  const ports = AclEngine.invalidPortRange(rule);
  if (ports) return { error: ports, code: 'invalid_port_range' };
  const protocol = String(rule.protocol || 'ALL').toUpperCase();
  if (!['TCP', 'UDP', 'ICMP', 'ALL'].includes(protocol)) {
    return { error: 'protocol must be TCP, UDP, ICMP or ALL' };
  }
  // A node judges ICMP as port 0, so a rule for ICMP on port 8080 would match nothing at all.
  if (protocol === 'ICMP' && AclEngine.portRangeOf(rule).start > 0) {
    return { error: 'ICMP has no ports: leave port_start and port_end out', code: 'invalid_port_range' };
  }
  if (!['ACCEPT', 'DROP'].includes(String(rule.action || 'ACCEPT').toUpperCase())) {
    return { error: 'action must be ACCEPT or DROP' };
  }
  return null;
}

/**
 * The same for an update. An older rule that would be refused today can still be switched off
 * or described; what the update states, and a rule it switches on, must be right.
 */
function invalidUpdate(existing, updates) {
  if (updates.priority === null) return { error: 'priority cannot be empty', code: 'invalid_priority' };
  const text = invalidText(updates);
  if (text) return text;
  const empty = ['action', 'protocol', 'source_cidr', 'destination_cidr', 'description'].find(
    (key) => updates[key] === null || (updates[key] === '' && key !== 'description')
  );
  if (empty) return { error: `${empty} cannot be empty` };
  const twice = twoAtOneEnd(updates);
  if (twice) return twice;
  const bare = ENDS.find(
    (end) => updates[`${end}_group_id`] === null && !updates[`${end}_cidr`] && existing[`${end}_group_id`]
  );
  if (bare) return { error: `${bare}_cidr is needed when the group goes` };
  const states = ['protocol', 'port_start', 'port_end', 'action'].some((key) => updates[key] !== undefined);
  if (states || updates.enabled)
    return invalidRule({
      ...existing,
      ...ENDS.reduce((all, end) => ({ ...all, ...AclEngine.endOf(updates, end) }), {}),
      ...withoutEnds(updates)
    });
  const cidr = invalidCidr(updates);
  return cidr ? { error: cidr } : invalidPriority(updates);
}

const withoutEnds = (updates) =>
  Object.fromEntries(Object.entries(updates).filter(([key]) => !/^(source|destination)_(cidr|group_id)$/.test(key)));

const inWords = (rule) =>
  `${AclEngine.endWords(rule, 'source')} -> ${AclEngine.endWords(rule, 'destination')} ${rule.action}`;

// The rule as the audit row keeps it: enough to rebuild the change, nothing else.
function ruleState(rule) {
  if (!rule) return null;
  const { id, priority, protocol, port_start, port_end, action, description, enabled, organization_id } = rule;
  return {
    id,
    priority,
    ...Object.assign(
      {},
      ...ENDS.map((end) =>
        rule[`${end}_group_id`] ? { [`${end}_group`]: rule[`${end}_group`] } : { [`${end}_cidr`]: rule[`${end}_cidr`] }
      )
    ),
    protocol,
    port_start,
    port_end,
    action,
    description,
    enabled,
    organization_id
  };
}

function canManage(req, rule) {
  return isSuperAdmin(req) || rule.organization_id === orgOf(req);
}

/**
 * ACL rule administration and visual zero-trust policy engine.
 *
 * Exposes full CRUD for readable CIDR-based access control rules,
 * node policy compilation, live packet simulation, and organization
 * default policy (open vs zero-trust default-deny) management.
 */

// 1. List ACL rules & mesh status
router.get('/rules', requirePolicyReader, async (req, res, next) => {
  try {
    // Disabled rules are listed too: a rule switched off used to vanish from the console,
    // with no way left to switch it back on or to delete it.
    const rules = await AclEngine.listRulesForEditing(isSuperAdmin(req) ? undefined : orgOf(req));
    const active = rules.filter((r) => r.enabled);
    // A super-admin's list holds other organisations' rules, which say nothing about this network.
    const own = active.filter((r) => !r.organization_id || r.organization_id === orgOf(req));
    const epoch = await AclEngine.getEpoch('acl');

    return res.status(200).json({
      rules,
      epoch,
      policy_is_open: await policyIsOpen(req, own),
      count: rules.length,
      active_count: active.length
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 2. Create ACL rule
router.post('/rules', requireAdministrator, async (req, res, next) => {
  try {
    const bad = invalidRule(req.body || {});
    if (bad) return res.status(400).json(bad);
    const body = { ...req.body };
    const organizationId = await ruleOrganization(req, body);
    delete body.created_at;
    body.id = body.id || `acl-${crypto.randomBytes(6).toString('hex')}`;

    const creation = await AclPolicyGuard.withPolicyLock(async () => {
      await AclPolicyGuard.assertChangeAllowed({
        kind: 'create',
        rule: AclPolicyGuard.normalizeRule(body, organizationId)
      });
      return AclEngine.createRule(body, { organizationId, returnAuditContext: true });
    });
    const id = creation.id;
    const created = (await AclEngine.listRuleById(id)) || { id };

    await logAuditEvent({
      eventType: 'ACL_RULE_CREATED',
      organizationId: creation.organizationId,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: id,
      targetType: 'acl_rule',
      message: `ACL rule ${id} created: ${inWords(created)}`,
      ipAddress: req.ip,
      metadata: { before: null, after: ruleState(created) }
    });

    return res.status(201).json({
      rule: created,
      epoch: await AclEngine.getEpoch('acl')
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 2b. Create several rules as one change: checked together, written together or not at all.
const MAX_BATCH = 200;

router.post('/rules/batch', requireAdministrator, async (req, res, next) => {
  try {
    const list = req.body && req.body.rules;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BATCH) {
      return res.status(400).json({ error: `rules must be a list of 1 to ${MAX_BATCH} rules` });
    }
    const organizationId = await rulesOrganization(req, list);
    // Written at one instant, so among equal priorities the ids keep the order they were given in.
    const group = crypto.randomBytes(6).toString('hex');
    const rules = [];
    for (const [i, item] of list.entries()) {
      const bad = invalidRule(item);
      if (bad) return res.status(400).json(bad);
      const rule = { ...item, id: `acl-${group}-${String(i).padStart(3, '0')}`, created_at: undefined };
      rules.push(AclPolicyGuard.normalizeRule(rule, organizationId));
    }

    await AclPolicyGuard.withPolicyLock(async () => {
      await AclPolicyGuard.assertChangeAllowed({ kind: 'create-many', rules });
      await transaction(async (client) => {
        for (const rule of rules) await AclEngine.createRule(rule, { organizationId, client, bump: false });
        await AclEngine.bumpEpoch('acl', client);
      });
    });

    const created = [];
    for (const rule of rules) {
      const stored = (await AclEngine.listRuleById(rule.id)) || rule;
      created.push(stored);
      await logAuditEvent({
        eventType: 'ACL_RULE_CREATED',
        organizationId: stored.organization_id,
        severity: 'warn',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: rule.id,
        targetType: 'acl_rule',
        message: `ACL rule ${rule.id} created: ${inWords(stored)}`,
        ipAddress: req.ip,
        metadata: { before: null, after: ruleState(stored) }
      });
    }
    return res.status(201).json({ rules: created, epoch: await AclEngine.getEpoch('acl') });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 2c. What a change would cut off or open, by device. Writes nothing.
router.post('/impact', requireAdministrator, async (req, res, next) => {
  try {
    const { create, update, remove, default_policy } = req.body || {};
    const given = [create, update, remove, default_policy].filter((v) => v !== undefined);
    if (given.length !== 1) {
      return res.status(400).json({ error: 'give exactly one of create, update, remove or default_policy' });
    }
    const id = update !== undefined ? update && update.id : remove;
    let existing = null;
    if (update !== undefined || remove !== undefined) {
      existing = typeof id === 'string' && !id.includes('\0') ? await AclEngine.listRuleById(id) : null;
      if (!existing || !canManage(req, existing)) return res.status(404).json({ error: `no ACL rule ${id}` });
    }
    if (create !== undefined && (!Array.isArray(create) || create.length === 0 || create.length > MAX_BATCH)) {
      return res.status(400).json({ error: `create must be a list of 1 to ${MAX_BATCH} rules` });
    }
    // The rule's own organisation, as the save has it. For a rule of the whole platform the
    // answer covers the caller's organisation and says so.
    const ruleOrg = existing
      ? existing.organization_id
      : create !== undefined
        ? await rulesOrganization(req, create)
        : orgOf(req);
    const org = ruleOrg || orgOf(req);
    const defaultPolicy = await AclPolicyGuard.defaultPolicyOf(org);
    const before = { rules: await AclEngine.listRules(org), defaultPolicy };
    let change = null;
    let after;

    if (default_policy !== undefined) {
      if (!['open', 'deny'].includes(default_policy)) {
        return res.status(400).json({ error: 'default_policy must be either "open" or "deny"' });
      }
      after = { rules: before.rules, defaultPolicy: default_policy };
      change = { kind: 'default-policy', organizationId: org, defaultPolicy: default_policy };
    } else if (create !== undefined) {
      const rules = [];
      for (const [i, item] of create.entries()) {
        const bad = invalidRule(item);
        if (bad) return res.status(400).json(bad);
        const id = `candidate-${String(i).padStart(3, '0')}`;
        rules.push(AclPolicyGuard.normalizeRule({ ...item, id, created_at: undefined }, org));
      }
      change = { kind: 'create-many', rules };
    } else {
      if (update !== undefined) {
        const bad = invalidUpdate(existing, update);
        if (bad) return res.status(400).json(bad);
        change = { kind: 'update', rule: AclPolicyGuard.mergeUpdate(existing, update) };
      } else {
        change = { kind: 'delete', id: existing.id, organizationId: existing.organization_id };
      }
    }
    after = after || { rules: await AclPolicyGuard.candidateRules(org, change), defaultPolicy };

    const impact = await AclImpact.compare({
      organizationId: org,
      accessTier: accessTierOf(req),
      before,
      after,
      cancelled: () => res.destroyed
    });
    if (!impact) return;
    return res.status(200).json({ ...impact, every_organization: ruleOrg === null });
  } catch (err) {
    next(err);
  }
});

// 3. Update ACL rule
router.put('/rules/:id', requireAdministrator, async (req, res, next) => {
  try {
    const updates = req.body || {};
    let before = null;
    let bad = null;
    const updated = await AclPolicyGuard.withPolicyLock(async () => {
      // Read inside the lock: the state the guard judges is the state that is replaced.
      const existing = await AclEngine.listRuleById(req.params.id);
      if (!existing || !(await canManage(req, existing))) return null;
      bad = invalidUpdate(existing, updates);
      if (bad) return null;
      before = existing;
      await AclPolicyGuard.assertChangeAllowed({ kind: 'update', rule: AclPolicyGuard.mergeUpdate(existing, updates) });
      return AclEngine.updateRule(req.params.id, updates);
    });
    if (bad) return res.status(400).json(bad);
    if (!updated) {
      return res.status(404).json({ error: `no ACL rule ${req.params.id}` });
    }

    await logAuditEvent({
      eventType: 'ACL_RULE_UPDATED',
      organizationId: updated.organization_id,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'acl_rule',
      message: `ACL rule ${req.params.id} updated: ${inWords(updated)}`,
      ipAddress: req.ip,
      metadata: { before: ruleState(before), after: ruleState(updated) }
    });

    return res.status(200).json({
      rule: updated,
      epoch: await AclEngine.getEpoch('acl')
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 4. Delete ACL rule
router.delete('/rules/:id', requireAdministrator, async (req, res, next) => {
  try {
    let existing = null;
    const removal = await AclPolicyGuard.withPolicyLock(async () => {
      existing = await AclEngine.listRuleById(req.params.id);
      if (!existing || !(await canManage(req, existing))) return null;
      await AclPolicyGuard.assertChangeAllowed({
        kind: 'delete',
        id: existing.id,
        organizationId: existing.organization_id
      });
      return AclEngine.deleteRule(req.params.id, { returnAuditContext: true });
    });
    if (!removal || !removal.rule) return res.status(404).json({ error: `no ACL rule ${req.params.id}` });

    await logAuditEvent({
      eventType: 'ACL_RULE_DELETED',
      organizationId: removal.rule.organization_id,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'acl_rule',
      message: `ACL rule ${req.params.id} deleted`,
      ipAddress: req.ip,
      metadata: { before: ruleState(existing), after: null }
    });

    const remaining = await AclEngine.listRules(orgOf(req));
    return res.status(200).json({
      deleted: req.params.id,
      epoch: await AclEngine.getEpoch('acl'),
      policy_is_open: await policyIsOpen(req, remaining)
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 5. Get organization default policy
router.get('/default-policy', requirePolicyReader, async (req, res, next) => {
  try {
    const orgId = req.user.organization_id || 'org-default';
    let defaultPolicy = 'deny';
    let orgName = 'Default Organization';

    if (isPostgres()) {
      const pool = getPgPool();
      const orgRes = await pool.query('SELECT id, name, default_policy FROM organizations WHERE id = $1', [orgId]);
      if (orgRes.rows.length > 0) {
        defaultPolicy = orgRes.rows[0].default_policy || 'deny';
        orgName = orgRes.rows[0].name;
      }
    }

    return res.status(200).json({
      organization_id: orgId,
      organization_name: orgName,
      default_policy: defaultPolicy
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 6. Update organization default policy
router.put('/default-policy', requireAdministrator, async (req, res, next) => {
  try {
    const { default_policy } = req.body || {};
    if (!default_policy || !['open', 'deny'].includes(default_policy)) {
      return res.status(400).json({ error: 'default_policy must be either "open" or "deny"' });
    }

    const orgId = req.user.organization_id || 'org-default';
    let previous = null;

    if (isPostgres()) {
      const pool = getPgPool();
      await AclPolicyGuard.withPolicyLock(async () => {
        const cur = await pool.query('SELECT default_policy FROM organizations WHERE id = $1', [orgId]);
        previous = cur.rows[0] ? cur.rows[0].default_policy : null;
        await AclPolicyGuard.assertChangeAllowed({
          kind: 'default-policy',
          organizationId: orgId,
          defaultPolicy: default_policy
        });
        await pool.query('UPDATE organizations SET default_policy = $1, updated_at = NOW() WHERE id = $2', [
          default_policy,
          orgId
        ]);
      });
    }

    await AclEngine.bumpEpoch('acl');

    await logAuditEvent({
      eventType: 'ACL_DEFAULT_POLICY_CHANGED',
      organizationId: orgId,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: orgId,
      targetType: 'organization',
      message: `Organization ${orgId} default policy changed to ${default_policy}`,
      ipAddress: req.ip,
      metadata: { before: { default_policy: previous }, after: { default_policy } }
    });

    return res.status(200).json({
      organization_id: orgId,
      default_policy,
      epoch: await AclEngine.getEpoch('acl')
    });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 6b. The devices of one person among themselves (ADR 0088).
const ownDevicesAsked = (body) => {
  const { mode, devices = [], default_policy: defaultPolicy } = body || {};
  if (!OwnDevices.MODES.includes(mode)) return { error: `mode must be one of ${OwnDevices.MODES.join(', ')}` };
  if (!Array.isArray(devices) || devices.length > 1000 || devices.some((id) => typeof id !== 'string')) {
    return { error: 'devices must be a list of ids' };
  }
  if (defaultPolicy !== undefined && !['open', 'deny'].includes(defaultPolicy)) {
    return { error: 'default_policy must be either "open" or "deny"' };
  }
  return { mode, devices, defaultPolicy };
};

router.get('/own-devices', requireAdministrator, async (req, res, next) => {
  try {
    return res.json(await OwnDevices.view(orgOf(req), accessTierOf(req) === 'root'));
  } catch (err) {
    next(err);
  }
});

// What it would open and close, by device. Writes nothing.
router.post('/own-devices/impact', requireAdministrator, async (req, res, next) => {
  try {
    const asked = ownDevicesAsked(req.body);
    if (asked.error) return res.status(400).json({ error: asked.error });
    const seesHidden = accessTierOf(req) === 'root';
    const compare = ({ before, after }) =>
      AclImpact.compare({
        organizationId: orgOf(req),
        accessTier: accessTierOf(req),
        before,
        after,
        cancelled: () => res.destroyed
      });
    const impact = await OwnDevices.set(orgOf(req), asked, { seesHidden, look: compare });
    if (!impact) return;
    return res.json(impact);
  } catch (err) {
    if (err.code === 'no_such_device') return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.put('/own-devices', requireAdministrator, async (req, res, next) => {
  try {
    const asked = ownDevicesAsked(req.body);
    if (asked.error) return res.status(400).json({ error: asked.error });
    const org = orgOf(req);
    const seesHidden = accessTierOf(req) === 'root';
    const previous = await OwnDevices.modeOf(org);
    await OwnDevices.set(org, asked, { seesHidden });
    await logAuditEvent({
      eventType: 'ACL_OWN_DEVICES_CHANGED',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: org,
      targetType: 'organization',
      message: `Devices of the same person among themselves: ${asked.mode}`,
      ipAddress: req.ip,
      metadata: {
        before: previous,
        after: asked.mode,
        devices: asked.devices.length,
        default_policy: asked.defaultPolicy
      }
    });
    return res.json(await OwnDevices.view(org, seesHidden));
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    if (err.code === 'no_such_device') return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// 7. Live packet policy simulation
router.post('/simulate', requirePolicyReader, async (req, res, next) => {
  try {
    const { source_ip, destination_ip, protocol, port } = req.body || {};
    if (!source_ip || !destination_ip) {
      return res.status(400).json({ error: 'source_ip and destination_ip are required' });
    }

    const orgId = req.user.organization_id || 'org-default';
    let defaultPolicy = 'deny';
    if (isPostgres()) {
      const pool = getPgPool();
      const orgRes = await pool.query('SELECT default_policy FROM organizations WHERE id = $1', [orgId]);
      if (orgRes.rows.length > 0) {
        defaultPolicy = orgRes.rows[0].default_policy || 'deny';
      }
    }

    const result = await AclEngine.simulatePacket({
      source_ip,
      destination_ip,
      protocol: protocol || 'ALL',
      port: port !== undefined ? Number(port) : 0,
      defaultPolicy,
      organizationId: orgId,
      accessTier: accessTierOf(req)
    });

    return res.status(200).json(result);
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 8. The policy a given node will enforce
router.get('/compiled/:nodeId', async (req, res, next) => {
  try {
    const notFound = () => res.status(404).json({ error: `no node ${req.params.nodeId}` });
    if (!(await readableNode(req, req.params.nodeId))) return notFound();

    const policy = await AclEngine.compilePolicyFor(req.params.nodeId);
    if (!policy) return notFound();
    return res.status(200).json(await withoutHiddenPeers(req, policy));
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 9. Preview compiled policy with a draft/candidate rule
router.post('/preview', requireAdministrator, async (req, res, next) => {
  try {
    const { node_id, candidate_rule } = req.body || {};
    if (!node_id) {
      return res.status(400).json({ error: 'node_id is required' });
    }

    if (!(await readableNode(req, node_id, { adminView: true }))) {
      return res.status(404).json({ error: `no node ${node_id}` });
    }
    const bad = candidate_rule ? invalidRule(candidate_rule) : null;
    if (bad) return res.status(400).json(bad);
    const preview = await AclEngine.compilePreview(node_id, candidate_rule);
    if (!preview) {
      return res.status(404).json({ error: `no node ${node_id}` });
    }

    return res.status(200).json(await withoutHiddenPeers(req, preview));
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

// 10. Policy tests (ADR 0028): assertions every ACL save is checked against.
router.get('/tests', requirePolicyReader, async (req, res, next) => {
  try {
    return res.status(200).json({ tests: await AclPolicyGuard.listTests(orgOf(req)) });
  } catch (err) {
    next(err);
  }
});

router.post('/tests', requireAdministrator, async (req, res, next) => {
  try {
    const test = await AclPolicyGuard.createTest(orgOf(req), req.body, req.user.id, {
      accessTier: accessTierOf(req)
    });
    await logAuditEvent({
      eventType: 'ACL_POLICY_TEST_CREATED',
      organizationId: orgOf(req),
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: test.id,
      targetType: 'acl_policy_test',
      message: `Policy test ${test.id}: ${test.source_ip} -> ${test.destination_ip} ${test.protocol}/${test.port} expects ${test.expect}`,
      ipAddress: req.ip,
      metadata: { before: null, after: test }
    });
    return res.status(201).json({ test });
  } catch (err) {
    if (refusedByPolicyTests(res, err)) return;
    next(err);
  }
});

router.delete('/tests/:id', requireAdministrator, async (req, res, next) => {
  try {
    const before = (await AclPolicyGuard.listTests(orgOf(req))).find((t) => t.id === req.params.id);
    if (!before || !(await AclPolicyGuard.deleteTest(orgOf(req), req.params.id))) {
      return res.status(404).json({ error: `no policy test ${req.params.id}` });
    }
    await logAuditEvent({
      eventType: 'ACL_POLICY_TEST_DELETED',
      organizationId: orgOf(req),
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'acl_policy_test',
      message: `Policy test ${req.params.id} deleted`,
      ipAddress: req.ip,
      metadata: { before, after: null }
    });
    return res.status(200).json({ deleted: req.params.id });
  } catch (err) {
    next(err);
  }
});

router.post('/tests/run', requirePolicyReader, async (req, res, next) => {
  try {
    return res.status(200).json(await AclPolicyGuard.runTests(orgOf(req)));
  } catch (err) {
    next(err);
  }
});

module.exports = router;
