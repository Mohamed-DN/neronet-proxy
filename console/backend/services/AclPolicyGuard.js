/**
 * Policy guard (ADR 0028 pair 1): stored assertions checked on every ACL save.
 *
 * An administrator records what the network must do ("100.64.20.1 reaches
 * 100.64.20.2 on TCP 22", or "is dropped"). Every write that can change a verdict --
 * a rule created, updated, disabled or deleted, or the default policy changed -- is
 * evaluated first against the candidate rule set of every organisation it reaches,
 * with the same function the simulator uses, and refused when an assertion would
 * break. Nothing is written for a refused save.
 *
 * The check and the write run under one PostgreSQL advisory lock, so two saves that
 * are each safe cannot together break an assertion: the second one is evaluated
 * against the first one's result.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const AclEngine = require('./AclEngine');
const { withMembers } = require('./AccessGroups');
const { NONE, EVERYTHING, hiddenNode } = require('./HiddenGroups');

// 0x0A1C0028: "ACL", ADR 0028. Any constant works as long as only this guard takes it.
const LOCK_KEY = 0x0a1c0028;
/** Every address NeroNet gives out: devices, services and home networks. */
const MESH = '100.64.0.0/10';
const PROTOCOLS = new Set(['TCP', 'UDP', 'ICMP', 'ALL']);
const VERDICTS = new Set(['ACCEPT', 'DROP']);
const EVERY_HOUR = { everyHour: true };

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Run fn while holding the guard's lock. Released on every path, also on a throw. Changes of this process wait here for
 * their turn, and not in the database: there each would hold a connection, and the one whose turn it is needs a second.
 */
let last = Promise.resolve();
function withPolicyLock(fn) {
  const mine = last.then(() => locked(fn));
  last = mine.catch(() => {});
  return mine;
}

async function locked(fn) {
  const client = await getPgPool().connect();
  let broken;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch((err) => {
      broken = err;
    });
    // A connection that may still hold the lock is closed: back in the pool it would stop every later change.
    client.release(broken);
  }
}

/** A group, or a range; without either it is everything. */
const normalEnd = (rule, end) =>
  rule[`${end}_group_id`]
    ? { [`${end}_group_id`]: rule[`${end}_group_id`] }
    : { [`${end}_cidr`]: rule[`${end}_cidr`] || '0.0.0.0/0' };

/** A rule in the shape AclEngine stores and evaluates, from a request body. */
function normalizeRule(rule, organizationId) {
  const ports = AclEngine.portRangeOf(rule);
  return {
    id: rule.id,
    // Zero is refused today, but an older rule can hold it and is judged by it.
    priority: Number(rule.priority ?? 100),
    ...normalEnd(rule, 'source'),
    ...normalEnd(rule, 'destination'),
    protocol: String(rule.protocol || 'ALL').toUpperCase(),
    port_start: ports.start,
    port_end: ports.end,
    action: String(rule.action || 'ACCEPT').toUpperCase(),
    description: rule.description || '',
    enabled: rule.enabled === undefined ? true : Boolean(rule.enabled),
    organization_id: organizationId,
    created_at: rule.created_at
  };
}

/** One end of a stored rule alone; a group has no range to copy. */
const withEnd = (rule, end) =>
  rule[`${end}_group_id`] ? { [`${end}_group_id`]: rule[`${end}_group_id`] } : { [`${end}_cidr`]: rule[`${end}_cidr`] };

/** The rule an update would leave, merged the way AclEngine.updateRule merges it. */
function mergeUpdate(existing, updates) {
  const pick = (k) => (updates[k] !== undefined ? updates[k] : existing[k]);
  const end = (name) => normalEnd({ ...withEnd(existing, name), ...AclEngine.endOf(updates, name) }, name);
  return normalizeRule(
    {
      id: existing.id,
      priority: pick('priority'),
      ...end('source'),
      ...end('destination'),
      protocol: pick('protocol'),
      port_start: pick('port_start'),
      port_end: pick('port_end'),
      action: pick('action'),
      description: pick('description'),
      enabled: pick('enabled'),
      created_at: existing.created_at
    },
    existing.organization_id
  );
}

/**
 * The enabled rules that would apply to organisationId's nodes after `change`.
 *
 * change: { kind: 'create', rule } | { kind: 'create-many', rules } | { kind: 'update', rule }
 *         | { kind: 'delete', id } | { kind: 'replace', removedIds, rules } | null.
 * For create and update, every rule is already normalised and carries organization_id.
 */
async function candidateRules(organizationId, change, options) {
  let rules = await AclEngine.listRules(organizationId, null, options);
  if (!change) return rules;

  const removed = new Set(change.removedIds || [change.kind === 'delete' ? change.id : change.rule && change.rule.id]);
  rules = rules.filter((r) => !removed.has(r.id));

  const added = change.rules || (change.kind === 'delete' ? [] : [change.rule]);
  // A rule of the whole platform names no group, so the members are those of this organisation.
  const applying = added.filter((r) => r.organization_id === null || r.organization_id === organizationId);
  rules.push(...(await withMembers(applying, organizationId)).filter((r) => r.enabled));
  return AclEngine.withServices(rules);
}

async function defaultPolicyOf(organizationId) {
  const res = await getPgPool().query('SELECT default_policy FROM organizations WHERE id = $1', [organizationId]);
  return (res.rows[0] && res.rows[0].default_policy) || 'deny';
}

/** The assertions of an organisation, without those that are about something hidden from this sight. */
async function listTests(organizationId, sight = EVERYTHING, client = null) {
  const res = await (client || getPgPool()).query(
    `SELECT id, organization_id, host(source_ip) AS source_ip, host(destination_ip) AS destination_ip,
            protocol, port, expect, description, created_by, created_at
       FROM acl_policy_tests WHERE organization_id = $1 ORDER BY created_at ASC, id ASC`,
    [organizationId]
  );
  return seenBy(res.rows, sight);
}

/** Whether something this sight may know of has the address: a device, a service or something in a home network. */
async function knows(organizationId, address, sight) {
  const { rows } = await getPgPool().query(
    `SELECT 1 FROM nodes n WHERE COALESCE(n.organization_id, 'org-default') = $1 AND n.overlay_ipv4 = $2
        AND NOT ${hiddenNode('n', '$3')}`,
    [organizationId, address, sight]
  );
  return (
    rows.length > 0 ||
    Boolean(await require('./ServiceNames').deviceBehind(address, organizationId, sight)) ||
    (await require('./WholeNetwork').standsForHome(organizationId, address, sight))
  );
}

/** Whether the address belongs to something hidden from this sight. An address nothing has is not. */
async function isHiddenAddress(organizationId, address, sight) {
  if (!AclEngine.cidrContains(MESH, address)) return false;
  return !(await knows(organizationId, address, sight)) && knows(organizationId, address, EVERYTHING);
}

/** Those of these assertions, or of their failures, that name nothing hidden from this sight. */
async function seenBy(entries, sight) {
  if (sight === EVERYTHING) return entries;
  const seen = [];
  for (const entry of entries) {
    const { organization_id: org, source_ip: source, destination_ip: destination } = entry;
    if (await isHiddenAddress(org, source, sight)) continue;
    if (!(await isHiddenAddress(org, destination, sight))) seen.push(entry);
  }
  return seen;
}

/** The organisations whose assertions a rule change can break. */
async function organisationsReachedBy(ruleOrganizationId) {
  if (ruleOrganizationId) return [ruleOrganizationId];
  const res = await getPgPool().query('SELECT DISTINCT organization_id FROM acl_policy_tests ORDER BY organization_id');
  return res.rows.map((r) => r.organization_id);
}

/**
 * Assertions of one organisation that the given rule set and default policy break. A change that is not committed yet
 * gives its client, so that the lists are judged as they will be.
 *
 * An access with hours is judged as if they were always (EVERY_HOUR): one that opens later must not get past a DROP, and one
 * that is closed at night must not refuse every change until the morning. Without `rules`, those in force.
 */
async function failingTests({ organizationId, rules = null, defaultPolicy, tests = null, client }) {
  const failures = [];
  const judged = rules || (await AclEngine.listRules(organizationId, client, EVERY_HOUR));
  for (const t of tests || (await listTests(organizationId, EVERYTHING, client))) {
    // Everything: an assertion is about the real policy, not about what its author sees.
    const result = await AclEngine.simulatePacket({
      source_ip: t.source_ip,
      destination_ip: t.destination_ip,
      protocol: t.protocol,
      port: Number(t.port),
      defaultPolicy,
      organizationId,
      sight: EVERYTHING,
      rules: judged,
      ...EVERY_HOUR,
      client
    });
    if (result.verdict !== t.expect) {
      failures.push({
        test_id: t.id || null,
        organization_id: organizationId,
        description: t.description || '',
        source_ip: t.source_ip,
        destination_ip: t.destination_ip,
        protocol: t.protocol,
        port: Number(t.port),
        expect: t.expect,
        got: result.verdict,
        reason: result.reason
      });
    }
  }
  return failures;
}

/**
 * Failures a change would cause, across every organisation it reaches.
 *
 * change:
 *   { kind: 'create', rule }          rule normalised, with organization_id
 *   { kind: 'create-many', rules }    the same, all of one organisation
 *   { kind: 'update', rule }          the merged rule after the update
 *   { kind: 'delete', id, organizationId }
 *   { kind: 'replace', removedIds, rules, organizationId }   some rules go, others come, in one save
 *   { kind: 'default-policy', organizationId, defaultPolicy }
 */
async function failuresFor(change) {
  if (change.kind === 'default-policy') {
    return failingTests({ organizationId: change.organizationId, defaultPolicy: change.defaultPolicy });
  }
  const ruleOrg = ['delete', 'replace'].includes(change.kind)
    ? change.organizationId
    : (change.rule || change.rules[0]).organization_id;
  const failures = [];
  for (const orgId of await organisationsReachedBy(ruleOrg)) {
    const rules = await candidateRules(orgId, change, EVERY_HOUR);
    failures.push(
      ...(await failingTests({ organizationId: orgId, rules, defaultPolicy: await defaultPolicyOf(orgId) }))
    );
  }
  return failures;
}

/** The error a refused save answers with. */
function refusal(failures) {
  const err = new Error('policy_tests_failed');
  err.status = 409;
  err.failures = failures;
  return err;
}

/** Throw a 409 refusal when the change would break an assertion. */
async function assertChangeAllowed(change) {
  const failures = await failuresFor(change);
  if (failures.length > 0) throw refusal(failures);
}

function validateTest(body) {
  const t = body || {};
  for (const field of ['source_ip', 'destination_ip']) {
    const ip = String(t[field] || '').trim();
    if (!ip || ip.includes('/') || !AclEngine.parseCidr(ip)) throw badRequest(`${field} must be an IPv4 address`);
  }
  const protocol = String(t.protocol || 'ALL').toUpperCase();
  if (!PROTOCOLS.has(protocol)) throw badRequest('protocol must be TCP, UDP, ICMP or ALL');
  const port = t.port === undefined || t.port === null || t.port === '' ? 0 : Number(t.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw badRequest('port must be an integer from 0 to 65535');
  const expect = String(t.expect || '').toUpperCase();
  if (!VERDICTS.has(expect)) throw badRequest('expect must be ACCEPT or DROP');
  const description = String(t.description || '');
  if (description.length > 500) throw badRequest('description is limited to 500 characters');
  return {
    source_ip: String(t.source_ip).trim(),
    destination_ip: String(t.destination_ip).trim(),
    protocol,
    port,
    expect,
    description
  };
}

/**
 * A test is judged by what really happens, so it can only be about addresses its author may know: a device they see, a
 * service or something in a home network. One answer for hidden and for unused addresses.
 */
async function refuseUnknownAddresses(organizationId, test, sight) {
  for (const address of new Set([test.source_ip, test.destination_ip])) {
    if (!AclEngine.cidrContains(MESH, address) || (await knows(organizationId, address, sight))) continue;
    throw Object.assign(badRequest(`no device you can see has the address ${address}`), { code: 'no_such_address' });
  }
}

/** Store an assertion, refused when the current policy already breaks it. Takes the lock. */
async function createTest(organizationId, body, actorId, { sight = NONE } = {}) {
  const test = validateTest(body);
  if (sight !== EVERYTHING) await refuseUnknownAddresses(organizationId, test, sight);
  return withPolicyLock(async () => {
    const failures = await failingTests({
      organizationId,
      defaultPolicy: await defaultPolicyOf(organizationId),
      tests: [test]
    });
    if (failures.length > 0) throw refusal(failures);

    const id = `apt-${crypto.randomBytes(6).toString('hex')}`;
    await getPgPool().query(
      `INSERT INTO acl_policy_tests (id, organization_id, source_ip, destination_ip, protocol, port, expect, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        organizationId,
        test.source_ip,
        test.destination_ip,
        test.protocol,
        test.port,
        test.expect,
        test.description,
        actorId
      ]
    );
    return (await listTests(organizationId)).find((t) => t.id === id);
  });
}

/** Delete an assertion of this organisation. False when there is none by that id. */
async function deleteTest(organizationId, id) {
  const res = await getPgPool().query(
    'DELETE FROM acl_policy_tests WHERE id = $1 AND organization_id = $2 RETURNING id',
    [id, organizationId]
  );
  return res.rows.length > 0;
}

/** Run the assertions this sight may read against the current policy. */
async function runTests(organizationId, sight) {
  const tests = await listTests(organizationId, sight);
  const failures = await failingTests({
    organizationId,
    defaultPolicy: await defaultPolicyOf(organizationId),
    tests
  });
  return { total: tests.length, failures };
}

module.exports = {
  candidateRules,
  defaultPolicyOf,
  withPolicyLock,
  normalizeRule,
  mergeUpdate,
  candidateRules,
  failingTests,
  failuresFor,
  assertChangeAllowed,
  refusal,
  listTests,
  seenBy,
  createTest,
  deleteTest,
  runTests
};
