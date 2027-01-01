/**
 * Zero-trust ACL compilation and delivery.
 *
 * Rules are authored against CIDRs, which is how an operator thinks. pkg/acl enforces
 * against an exact peer address -- CompiledFilterRule.AllowedPeerVIP, compared with
 * net.IP.Equal -- which is how a packet filter has to work. The control plane bridges
 * the two by expanding every rule into one entry per matching peer before delivery.
 *
 * That expansion is what "compiled" means in CompiledPeerPolicy, and it has a
 * consequence worth stating: the policy a node holds changes when the fleet changes,
 * not only when the rules do. Adding a node must bump the epoch.
 */

const crypto = require('crypto');

const { getDatabase, isPostgres, getPgPool } = require('../db/index');
const logger = require('../utils/logger');
const { rangeBeside, groupsOf, withMembers, withNames, atOneMoment } = require('./AccessGroups');
const { NONE, EVERYTHING, closedTo } = require('./HiddenGroups');

// --- IPv4 CIDR helpers -------------------------------------------------------

function ipToInt(ip) {
  const parts = String(ip).trim().split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

/** Parse "10.0.0.0/8" into a range. Accepts a bare address as a /32. */
function parseCidr(cidr) {
  // A range that is not there is a mistake of the caller, never "everything".
  if (cidr === undefined || cidr === null) throw new TypeError('a rule without a range was read as one with it');
  const text = String(cidr).trim();
  if (!text || text === 'any' || text === '*') {
    return { first: 0, last: 4294967295 };
  }

  const [addr, bitsText] = text.split('/');
  const base = ipToInt(addr);
  if (base === null) return null;

  const bits = bitsText === undefined ? 32 : Number(bitsText);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return null;

  const size = bits === 0 ? 4294967296 : 2 ** (32 - bits);
  const first = Math.floor(base / size) * size;

  return { first, last: first + size - 1 };
}

function cidrContains(cidr, ip) {
  const range = parseCidr(cidr);
  const value = ipToInt(ip);
  if (!range || value === null) return false;
  return value >= range.first && value <= range.last;
}

/**
 * Whether one end of a rule, 'source' or 'destination', covers an address. Every reader of rules asks here: that end is a
 * range or a group (ADR 0082), and a group covers more when it blocks than when it lets in (services/AccessGroups.js).
 */
function covers(rule, end, address) {
  if (!rule[`${end}_group_id`]) return cidrContains(rule[`${end}_cidr`], address);
  const members = rule[`${end}_members`];
  if (!members) throw new Error(`rule ${rule.id} came without the members of its group`);
  return members[String(rule.action).toUpperCase() === 'ACCEPT' ? 'allow' : 'block'].has(address);
}

/** One end of a rule in words, for the simulator and the audit trail. */
const endWords = (rule, end) =>
  rule[`${end}_group_id`] ? `the group ${rule[`${end}_group`]?.name || rule[`${end}_group_id`]}` : rule[`${end}_cidr`];

/** What is stored for one end of a rule: a group with the range that is safe beside it, or a range. */
function storedEnd(rule, end, action) {
  const group = rule[`${end}_group_id`] || null;
  return { group, cidr: group ? rangeBeside(action) : rule[`${end}_cidr`] || '0.0.0.0/0' };
}

function refuseGroupsEverywhere(ends, organizationId) {
  if (organizationId || !ends.some((end) => end.group)) return;
  throw Object.assign(new Error('a rule for every organisation cannot name a group, which belongs to one'), {
    status: 400
  });
}

// --- Port ranges --------------------------------------------------------------

const isUnset = (value) => value === null || value === undefined;

/**
 * The port range a rule covers, for every reader of a rule: the compiled policy, the
 * simulator, the policy guard and the exit rules. An absent bound is the open end of the
 * range; a bound that is present means what it says.
 */
function portRangeOf(rule) {
  return {
    start: isUnset(rule.port_start) ? 0 : Number(rule.port_start),
    end: isUnset(rule.port_end) ? 65535 : Number(rule.port_end)
  };
}

/** Why a rule's port range cannot be stored, or null when it can. */
function invalidPortRange(rule) {
  for (const key of ['port_start', 'port_end']) {
    const value = rule[key];
    if (isUnset(value)) continue;
    const numeric = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value));
    if (!numeric || !Number.isInteger(Number(value)) || Number(value) < 0 || Number(value) > 65535) {
      return `invalid ${key}: a port is a whole number from 0 to 65535`;
    }
  }
  const { start, end } = portRangeOf(rule);
  if (end === 0) return 'invalid port_end: the last port is at least 1; leave it out for no upper limit';
  return start > end ? 'invalid port range: port_start is above port_end' : null;
}

function refusePortRange(rule) {
  const reason = invalidPortRange(rule);
  if (!reason) return;
  const err = new Error(reason);
  err.status = 400;
  throw err;
}

// --- Storage -----------------------------------------------------------------

async function query(pgSql, pgParams, sqliteSql, sqliteParams, client = null) {
  if (isPostgres()) {
    return (await (client || getPgPool()).query(pgSql, pgParams)).rows;
  }

  const db = getDatabase();
  const statement = db.prepare(sqliteSql);
  if (/^\s*select/i.test(sqliteSql)) return statement.all(...sqliteParams);
  statement.run(...sqliteParams);
  return [];
}

async function getEpoch(name, client = null) {
  const rows = await query(
    'SELECT epoch FROM mesh_epochs WHERE name = $1',
    [name],
    'SELECT epoch FROM mesh_epochs WHERE name = ?',
    [name],
    client
  );
  return rows.length > 0 ? Number(rows[0].epoch) : 1;
}

/**
 * Advance an epoch so nodes re-fetch.
 *
 * Call this whenever the compiled result could differ: a rule changed, or the set of
 * nodes changed. Missing the second case is the subtle failure -- rules stay
 * identical while the peers they expand to do not.
 *
 * Inside a transaction both versions are held from the first change of either, always in this order: triggers move
 * them again at the commit (migrations 065 and 130), and two writers that took them the other way round would stop
 * each other. A transaction changes mesh_epochs only through here.
 */
async function bumpEpoch(name, client = null) {
  if (client && isPostgres()) await client.query('SELECT hold_mesh_versions()');
  await query(
    'UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = $1',
    [name],
    'UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = CURRENT_TIMESTAMP WHERE name = ?',
    [name],
    client
  );

  // The netmap is derived from the compiled policy and the route set, so anything
  // that moves either of those moves it too. Doing this here rather than at each
  // call site is deliberate: there are five of them across three services, and a
  // netmap version that fails to advance leaves a revoked peer reachable. An extra
  // bump costs one re-fetch of a document the node finds identical.
  if (name !== 'netmap') {
    await bumpEpoch('netmap', client);
  }

  return getEpoch(name, client);
}

/**
 * Advance the netmap version alone.
 *
 * For the changes that do not touch a rule or a route: quarantine, health, and a
 * node's reported endpoints.
 */
async function bumpNetmap(client = null) {
  return bumpEpoch('netmap', client);
}

const DEFAULT_ORG = 'org-default';

/**
 * The order rules are judged in. Among rules with one priority the older comes first: the id is
 * random, so ordering by it alone made the outcome of a tie a coin toss nobody could preview.
 * Milliseconds, because that is what a JavaScript Date keeps (byEvaluationOrder is the same order).
 */
const RULE_ORDER = "priority ASC, date_trunc('milliseconds', created_at) ASC, id ASC";

/** RULE_ORDER for rules in memory. One that is not stored yet will be the newest. */
const ageOf = (rule) => (rule.created_at ? new Date(rule.created_at).getTime() : Infinity);
function byEvaluationOrder(a, b) {
  if (Number(a.priority) !== Number(b.priority)) return Number(a.priority) - Number(b.priority);
  if (ageOf(a) !== ageOf(b)) return ageOf(a) < ageOf(b) ? -1 : 1;
  return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
}

/** A rule set in evaluation order, with what the services in it let in. Again after every change to the set. */
function withServices(rules) {
  return rules.some((r) => r.service_id) ? require('./ServiceAccess').admit(rules) : rules.sort(byEvaluationOrder);
}

/**
 * Enabled rules, in evaluation order.
 *
 * With an organisation, the rules that apply to its nodes: its own and the platform's
 * (organization_id NULL), and three kinds that are stored nowhere: those its services stand for (ADR 0053), which carry
 * service_id, those that close a pass (ADR 0090) or the entrance for links (ADR 0092), which carry `pass`, and those for
 * the devices of one person (ADR 0088), which carry `own` and come last.
 * Without one, every stored rule, for the platform super-admin. `everyHour`: see ServiceAccess.blocksOf.
 */
async function listRules(organizationId, client = null, { everyHour = false } = {}) {
  if (organizationId === undefined) {
    return query(
      `SELECT * FROM acl_rules WHERE enabled = TRUE ORDER BY ${RULE_ORDER}`,
      [],
      'SELECT * FROM acl_rules WHERE enabled = 1 ORDER BY priority ASC, id ASC',
      []
    );
  }
  const stored = await ownRules(organizationId, client);
  const services = await require('./ServiceAccess').blocksOf(organizationId, client || undefined, { everyHour });
  const own = isPostgres() ? await require('./OwnDevices').rulesOf(organizationId, client || undefined) : [];
  const passes = await require('./Passes').rulesOf(organizationId, client || undefined);
  const entrance = await require('./Links').rulesOf(organizationId, client || undefined);
  return withServices([...stored, ...services, ...passes, ...entrance, ...own]);
}

async function ownRules(organizationId, client) {
  const read = (on) =>
    query(
      `SELECT * FROM acl_rules WHERE enabled = TRUE AND (organization_id = $1 OR organization_id IS NULL)
      ORDER BY ${RULE_ORDER}`,
      [organizationId],
      `SELECT * FROM acl_rules WHERE enabled = 1 AND (organization_id = ? OR organization_id IS NULL)
      ORDER BY priority ASC, id ASC`,
      [organizationId],
      on
    );
  const rules = await read(client);
  if (groupsOf(rules).length === 0) return rules;
  // Rules and members as they were at one moment, or a map could hold the rules of before with the members of after.
  return atOneMoment(client, async (on) => withMembers(await read(on), organizationId, on));
}

/**
 * Every rule an administrator can edit, the disabled ones included, for the console's list.
 * Nothing that decides traffic may read this: listRules is the enabled set.
 */
async function listRulesForEditing(organizationId) {
  const scope = organizationId === undefined ? '' : 'WHERE organization_id = $1 OR organization_id IS NULL';
  const params = organizationId === undefined ? [] : [organizationId];
  const rules = await query(
    `SELECT * FROM acl_rules ${scope} ORDER BY ${RULE_ORDER}`,
    params,
    `SELECT * FROM acl_rules ${scope.replace('$1', '?')} ORDER BY priority ASC, id ASC`,
    params
  );
  return withNames(rules);
}

/** One rule by id, enabled or not; null when there is none. */
async function listRuleById(id) {
  const rows = await query('SELECT * FROM acl_rules WHERE id = $1', [id], 'SELECT * FROM acl_rules WHERE id = ?', [id]);
  return (await withNames(rows))[0] || null;
}

/**
 * Create a rule. organizationId scopes it to one organisation's nodes; null makes it a
 * platform rule, which applies in every organisation.
 */
async function createRule(
  rule,
  { organizationId = null, returnAuditContext = false, client = null, bump = true } = {}
) {
  refusePortRange(rule);
  const id = rule.id || `acl-${crypto.randomBytes(6).toString('hex')}`;
  const ports = portRangeOf(rule);
  const action = (rule.action || 'ACCEPT').toUpperCase();
  const [source, destination] = ['source', 'destination'].map((end) => storedEnd(rule, end, action));
  refuseGroupsEverywhere([source, destination], organizationId);
  await require('./ProviderGroups').refuseBlocking(client, action, [source.group, destination.group]);

  const values = [
    id,
    Number(rule.priority) || 100,
    source.cidr,
    destination.cidr,
    (rule.protocol || 'ALL').toUpperCase(),
    ports.start,
    ports.end,
    action,
    rule.description || '',
    organizationId,
    rule.enabled === undefined ? true : Boolean(rule.enabled)
  ];

  for (const cidr of [values[2], values[3]]) {
    if (!parseCidr(cidr)) {
      const err = new Error(`invalid CIDR: ${cidr}`);
      err.status = 400;
      throw err;
    }
  }

  const inserted = await query(
    `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, port_start, port_end, action, description, organization_id, enabled, source_group_id, destination_group_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING organization_id`,
    [...values, source.group, destination.group],
    `INSERT INTO acl_rules (id, priority, source_cidr, destination_cidr, protocol, port_start, port_end, action, description, organization_id, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [...values.slice(0, 10), values[10] ? 1 : 0],
    client
  );

  if (bump) await bumpEpoch('acl', client);
  return returnAuditContext ? { id, organizationId: inserted[0].organization_id } : id;
}

async function deleteRule(id, { returnAuditContext = false } = {}) {
  const removed = await query(
    'DELETE FROM acl_rules WHERE id = $1 RETURNING id, organization_id',
    [id],
    'DELETE FROM acl_rules WHERE id = ?',
    [id]
  );
  const epoch = await bumpEpoch('acl');
  return returnAuditContext ? { epoch, rule: removed[0] || null } : epoch;
}

// --- Compilation -------------------------------------------------------------

/**
 * Whether an organisation's open default still applies on top of its rules.
 *
 * An open mesh becomes an allow-list when the first ACCEPT rule is written, which is
 * how Tailscale behaves. DROP rules do not do that: they can only subtract, so a rule
 * set made of DROPs alone is read as "open, except these". Treating it as an
 * allow-list instead -- which is what this engine used to do -- turned one DROP into
 * an outage: nothing permitted anything, and pkg/acl denied every peer of every node.
 * A service (ADR 0053) decides for its own port only, so its rules do not count either, nor do those for the devices of
 * one person (ADR 0088).
 */
function opensByDefault(rules, defaultPolicy) {
  if (defaultPolicy !== 'open') return false;
  return !rules.some((r) => String(r.action).toUpperCase() === 'ACCEPT' && !r.service_id && !r.own);
}

/**
 * Compile the policy a single node should enforce.
 *
 * Returns null when the node is unknown.
 *
 * When no rules are configured the result permits every mesh peer. This is a
 * deliberate choice and the alternative is worse: pkg/acl defaults to deny, so an
 * empty rule set delivered to a fleet would black-hole all traffic the moment ACL
 * delivery was switched on. A mesh with no policy written is open; it becomes an
 * allow-list when the first ACCEPT rule is written. See opensByDefault for DROPs.
 *
 * With `ends` a rule says when it ends (`until`): only for a node that knows it (utils/ends.js).
 */
async function compilePolicyFor(nodeId, { ends = false } = {}) {
  return compileFor(nodeId, { ends });
}

// A node with no compartment is in its organisation's default one, `cmp-<org>`, the id
// migration 019 gives it. Nodes enrolled over the control plane carry none, so without
// this they would be a compartment of their own, cut off from every backfilled node.
const EFFECTIVE_COMPARTMENT = `COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))`;

/**
 * The organisation a node belongs to, that organisation's default policy, and the
 * compartment the node counts as being in.
 * Nodes enrolled before organisations existed have none and belong to the default one.
 */
async function nodeScope(nodeId) {
  const rows = await query(
    `SELECT n.id, n.overlay_ipv4, COALESCE(n.organization_id, '${DEFAULT_ORG}') AS organization_id,
            ${EFFECTIVE_COMPARTMENT} AS compartment_id, o.default_policy
       FROM nodes n
       LEFT JOIN organizations o ON o.id = COALESCE(n.organization_id, '${DEFAULT_ORG}')
      WHERE n.id = $1`,
    [nodeId],
    `SELECT n.id, n.overlay_ipv4, COALESCE(n.organization_id, '${DEFAULT_ORG}') AS organization_id,
            ${EFFECTIVE_COMPARTMENT} AS compartment_id, o.default_policy
       FROM nodes n
       LEFT JOIN organizations o ON o.id = COALESCE(n.organization_id, '${DEFAULT_ORG}')
      WHERE n.id = ?`,
    [nodeId]
  );
  return rows[0] || null;
}

/**
 * Compile a node's policy, optionally with a candidate rule added (for a preview).
 *
 * Two boundaries come before any rule, and a node outside them is not a candidate peer
 * at all -- no rule and no default can reach it, and the netmap never names it:
 *
 *   - the organisation. Before this, every node on the platform was a candidate peer
 *     and every rule applied everywhere, so two organisations with no rules could
 *     reach each other's nodes.
 *   - the compartment (ADR 0021). A sub-network: its nodes reach each other, and reach
 *     another compartment only through a peering with policy "allow", which connects
 *     the two both ways. Compartments existed for months as labels that changed
 *     nothing; a node in "Finance" reached a node in "Guests" as if they were one.
 *
 * Within those boundaries, with no applicable rule, the organisation's default policy
 * decides: "open" permits every peer, "deny" none, and so does an organisation whose
 * policy cannot be read. See opensByDefault for how rules change that.
 */
async function compileFor(nodeId, { candidateRule = null, ends = false } = {}) {
  // First, so that a change meanwhile gives new rules under the old number, and they are asked for once more. The other
  // way round old rules would count as the newest.
  const epoch = await getEpoch('acl');
  const self = await nodeScope(nodeId);
  if (!self) return null;

  const peerCompartment = EFFECTIVE_COMPARTMENT;
  // Ordered because the compiled policy is now part of the netmap, and the netmap has
  // to serialise to the same bytes for the same inputs: an unordered scan is free to
  // return the rows in a different sequence on the same data.
  const peers = await query(
    `SELECT n.id, n.overlay_ipv4 FROM nodes n
      WHERE n.id <> $1 AND n.is_quarantined = FALSE AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2
        AND (${peerCompartment} = $3
             OR EXISTS (SELECT 1 FROM compartment_peerings p
                         WHERE p.policy = 'allow'
                           AND ((p.src_compartment_id = $3 AND p.dst_compartment_id = ${peerCompartment})
                             OR (p.dst_compartment_id = $3 AND p.src_compartment_id = ${peerCompartment}))))
      ORDER BY n.id ASC`,
    [nodeId, self.organization_id, self.compartment_id],
    `SELECT n.id, n.overlay_ipv4 FROM nodes n
      WHERE n.id <> ? AND n.is_quarantined = 0 AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = ?
        AND (${peerCompartment} = ?
             OR EXISTS (SELECT 1 FROM compartment_peerings p
                         WHERE p.policy = 'allow'
                           AND ((p.src_compartment_id = ? AND p.dst_compartment_id = ${peerCompartment})
                             OR (p.dst_compartment_id = ? AND p.src_compartment_id = ${peerCompartment}))))
      ORDER BY n.id ASC`,
    [nodeId, self.organization_id, self.compartment_id, self.compartment_id, self.compartment_id]
  );

  let rules = await listRules(self.organization_id);
  if (candidateRule) {
    // Read by id, because a rule that is switched off keeps its age too.
    const stored = await listRuleById(candidateRule.id);
    const replaced = stored && [null, self.organization_id].includes(stored.organization_id) ? stored : null;
    rules = rules.filter((r) => r.id !== candidateRule.id);
    const [candidate] = await withMembers(
      [{ ...candidateRule, created_at: replaced ? replaced.created_at : undefined }],
      self.organization_id
    );
    if (candidate.enabled) rules.push(candidate);
    rules = withServices(rules);
  }

  if (rules.length === 0) {
    const open = self.default_policy === 'open';
    return {
      node_id: self.id,
      overlay_ipv4: self.overlay_ipv4,
      inbound_rules: open ? peers.map((p) => allowAll(p.overlay_ipv4)) : [],
      outbound_rules: open ? peers.map((p) => allowAll(p.overlay_ipv4)) : [],
      epoch
    };
  }

  const outbound = [];
  const inbound = [];

  for (const rule of rules) {
    const portRanges = [portRangeOf(rule)];
    const tag = { ...(candidateRule && { rule_id: rule.id }), ...(ends && rule.until && { until: rule.until }) };

    for (const peer of peers) {
      // Outbound: this node is the source, the peer is the destination.
      if (covers(rule, 'source', self.overlay_ipv4) && covers(rule, 'destination', peer.overlay_ipv4)) {
        outbound.push({
          allowed_peer_vip: peer.overlay_ipv4,
          protocol: rule.protocol,
          port_ranges: portRanges,
          action: rule.action,
          is_directional: true,
          ...tag
        });
      }

      // Inbound: the peer is the source, this node is the destination.
      if (covers(rule, 'source', peer.overlay_ipv4) && covers(rule, 'destination', self.overlay_ipv4)) {
        inbound.push({
          allowed_peer_vip: peer.overlay_ipv4,
          protocol: rule.protocol,
          port_ranges: portRanges,
          action: rule.action,
          is_directional: true,
          ...tag
        });
      }
    }
  }

  // The open default, after every rule. pkg/acl takes the first entry that matches,
  // so a DROP written above still wins for its pair and everything else stays open.
  if (opensByDefault(rules, self.default_policy)) {
    for (const peer of peers) {
      outbound.push(allowAll(peer.overlay_ipv4));
      inbound.push(allowAll(peer.overlay_ipv4));
    }
  }

  const policy = {
    node_id: self.id,
    overlay_ipv4: self.overlay_ipv4,
    inbound_rules: inbound,
    outbound_rules: outbound,
    epoch
  };
  if (!candidateRule) {
    const stored = rules.filter((r) => !r.service_id && !r.pass);
    outbound.unshift(...(await require('./DecoyService').attemptsFor(policy, stored, self.organization_id)));
  }
  return policy;
}

function allowAll(peerVip) {
  return {
    allowed_peer_vip: peerVip,
    protocol: 'ALL',
    port_ranges: [{ start: 0, end: 65535 }],
    action: 'ACCEPT',
    is_directional: false
  };
}

/** What an update says about one end: a range takes the place of a group, and a group that of a range. */
function endOf(updates, end) {
  const [cidr, group] = [`${end}_cidr`, `${end}_group_id`];
  if (updates[group]) return { [group]: updates[group], [cidr]: undefined };
  return updates[cidr] !== undefined ? { [cidr]: updates[cidr], [group]: null } : {};
}

async function updateRule(id, updates = {}) {
  const existingRows = await query(
    'SELECT * FROM acl_rules WHERE id = $1',
    [id],
    'SELECT * FROM acl_rules WHERE id = ?',
    [id]
  );
  if (!existingRows || existingRows.length === 0) return null;
  const existing = existingRows[0];

  const priority = updates.priority !== undefined ? Number(updates.priority) : Number(existing.priority);
  const protocol = (updates.protocol !== undefined ? updates.protocol : existing.protocol).toUpperCase();
  const merged = {
    port_start: updates.port_start !== undefined ? updates.port_start : existing.port_start,
    port_end: updates.port_end !== undefined ? updates.port_end : existing.port_end
  };
  // Only a change of the ports is checked, so an older rule can still be disabled as it is.
  if (updates.port_start !== undefined || updates.port_end !== undefined) refusePortRange(merged);
  const { start: port_start, end: port_end } = portRangeOf(merged);
  const action = (updates.action !== undefined ? updates.action : existing.action).toUpperCase();
  const description = updates.description !== undefined ? updates.description : existing.description;
  const enabled = updates.enabled !== undefined ? Boolean(updates.enabled) : Boolean(existing.enabled);
  const ends = ['source', 'destination'].map((end) => storedEnd({ ...existing, ...endOf(updates, end) }, end, action));
  refuseGroupsEverywhere(ends, existing.organization_id);
  await require('./ProviderGroups').refuseBlocking(
    null,
    action,
    ends.map((end) => end.group)
  );
  const [source_cidr, destination_cidr] = ends.map((end) => end.cidr);

  for (const cidr of [source_cidr, destination_cidr]) {
    if (!parseCidr(cidr)) {
      const err = new Error(`invalid CIDR: ${cidr}`);
      err.status = 400;
      throw err;
    }
  }

  const updatedRows = await query(
    `UPDATE acl_rules SET priority = $1, source_cidr = $2, destination_cidr = $3, protocol = $4,
     port_start = $5, port_end = $6, action = $7, description = $8, enabled = $9, updated_at = NOW(),
     source_group_id = $11, destination_group_id = $12 WHERE id = $10 RETURNING *`,
    [
      priority,
      source_cidr,
      destination_cidr,
      protocol,
      port_start,
      port_end,
      action,
      description,
      enabled,
      id,
      ends[0].group,
      ends[1].group
    ],
    `UPDATE acl_rules SET priority = ?, source_cidr = ?, destination_cidr = ?, protocol = ?,
     port_start = ?, port_end = ?, action = ?, description = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [priority, source_cidr, destination_cidr, protocol, port_start, port_end, action, description, enabled ? 1 : 0, id]
  );

  await bumpEpoch('acl');
  if (isPostgres()) return (await withNames(updatedRows))[0] || null;
  const legacyRows = await query(
    'SELECT * FROM acl_rules WHERE id = $1',
    [id],
    'SELECT * FROM acl_rules WHERE id = ?',
    [id]
  );
  return legacyRows[0] || null;
}

/**
 * Whether two overlay addresses sit in compartments that may reach each other: the
 * same compartment, or two joined by an "allow" peering. Null when either address is
 * not a node of the organisation, since the compartment boundary then says nothing.
 *
 * A node in a group hidden from this sight is not a node of the organisation as far as
 * the caller can tell: answering "different sub-networks" for its address and something
 * else for an unused one would confirm that it exists.
 */
async function compartmentsConnected(organizationId, vipA, vipB, sight = NONE) {
  const org = organizationId || DEFAULT_ORG;
  const hiddenOf = (param) =>
    `EXISTS (SELECT 1 FROM compartments hc WHERE hc.id = ${EFFECTIVE_COMPARTMENT} AND ${closedTo('hc', param)})`;
  const rows = await query(
    `SELECT n.overlay_ipv4, ${EFFECTIVE_COMPARTMENT} AS compartment_id, ${hiddenOf('$4')} AS is_hidden FROM nodes n
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND n.overlay_ipv4 IN ($2, $3)`,
    [org, vipA, vipB, sight],
    `SELECT n.overlay_ipv4, ${EFFECTIVE_COMPARTMENT} AS compartment_id, ${hiddenOf(null)} AS is_hidden FROM nodes n
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = ? AND n.overlay_ipv4 IN (?, ?)`,
    [org, vipA, vipB]
  );
  const visible = (r) => sight === EVERYTHING || !r.is_hidden;
  const a = rows.find((r) => r.overlay_ipv4 === vipA && visible(r));
  const b = rows.find((r) => r.overlay_ipv4 === vipB && visible(r));
  if (!a || !b) return null;
  if (a.compartment_id === b.compartment_id) return true;

  const peered = await query(
    `SELECT 1 FROM compartment_peerings WHERE policy = 'allow'
       AND ((src_compartment_id = $1 AND dst_compartment_id = $2) OR (src_compartment_id = $2 AND dst_compartment_id = $1))`,
    [a.compartment_id, b.compartment_id],
    `SELECT 1 FROM compartment_peerings WHERE policy = 'allow'
       AND ((src_compartment_id = ? AND dst_compartment_id = ?) OR (src_compartment_id = ? AND dst_compartment_id = ?))`,
    [a.compartment_id, b.compartment_id, b.compartment_id, a.compartment_id]
  );
  return peered.length > 0;
}

/** Which of these addresses are devices of groups hidden from this sight. */
async function hiddenAmong(organizationId, addresses, sight, client) {
  const org = organizationId || DEFAULT_ORG;
  const read = (first, second, third, param) =>
    `SELECT n.overlay_ipv4 FROM nodes n WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = ${first}
        AND n.overlay_ipv4 IN (${second}, ${third})
        AND EXISTS (SELECT 1 FROM compartments hc WHERE hc.id = ${EFFECTIVE_COMPARTMENT} AND ${closedTo('hc', param)})`;
  const params = [org, ...addresses];
  const rows = await query(read('$1', '$2', '$3', '$4'), [...params, sight], read('?', '?', '?', null), params, client);
  return new Set(rows.map((r) => r.overlay_ipv4));
}

/**
 * Whether a rule is about a packet, as far as whoever asks may know. An address in `unseen` is judged as one that no
 * device has: it is in no group, and no service lets it in or runs on it. What an administrator wrote as a range still
 * counts, because it says the same about an address that is not in use.
 */
function concerns(rule, source, destination, unseen) {
  if (unseen.has(source) && (rule.source_group_id || (rule.service_id && rule.action === 'ACCEPT'))) return false;
  if (unseen.has(destination) && (rule.destination_group_id || rule.service_id)) return false;
  return covers(rule, 'source', source) && covers(rule, 'destination', destination);
}

const matchedRule = (rule) => ({
  id: rule.id,
  priority: rule.priority,
  ...(rule.source_group_id ? { source_group: rule.source_group } : { source_cidr: rule.source_cidr }),
  ...(rule.destination_group_id
    ? { destination_group: rule.destination_group }
    : { destination_cidr: rule.destination_cidr }),
  protocol: rule.protocol,
  port_start: rule.port_start,
  port_end: rule.port_end,
  action: rule.action,
  description: rule.description
});

/**
 * Simulate packet evaluation against current ACL rules and mesh default policy.
 *
 * The device of a group hidden from this sight gets the answer of an address nobody has, whatever really becomes of
 * its packets: any other answer would say that it is there.
 */
async function simulatePacket({
  source_ip,
  destination_ip,
  protocol = 'ALL',
  port = 0,
  defaultPolicy = 'deny',
  organizationId,
  sight = NONE,
  rules: candidateRules = null,
  everyHour = false,
  client
}) {
  // A candidate set (already in evaluation order) is evaluated as given: the policy
  // guard asks what a save would do before anything is written (ADR 0028).
  const rules = candidateRules || (await listRules(organizationId));
  const proto = String(protocol).toUpperCase();
  const portNum = Number(port) || 0;

  // The address of a service stands for a port of its device, and the rules are about that (ADR 0065).
  const meant = await require('./ServiceNames').deviceBehind(destination_ip, organizationId, sight, client);
  if (meant) {
    const packet = { source_ip, destination_ip, protocol: proto, port: portNum };
    if (proto !== meant.protocol || !meant.at_ports.includes(portNum)) {
      return { verdict: 'DROP', matched_rule: null, reason: 'A service answers at its port alone', packet };
    }
    const said = await simulatePacket({
      source_ip,
      destination_ip: meant.address,
      protocol: proto,
      port: meant.port,
      defaultPolicy,
      organizationId,
      sight,
      rules,
      everyHour,
      client
    });
    return { ...said, packet };
  }

  const unseen =
    sight === EVERYTHING ? new Set() : await hiddenAmong(organizationId, [source_ip, destination_ip], sight, client);

  // An address that stands for something at home (ADR 0061).
  const home = await require('./WholeNetwork').simulate({
    organizationId,
    source: unseen.has(source_ip) ? null : source_ip,
    destination: destination_ip,
    protocol: proto,
    port: portNum,
    rules,
    sight,
    everyHour,
    client
  });
  if (home) {
    return {
      verdict: home.verdict,
      matched_rule: home.rule ? matchedRule(home.rule) : null,
      reason: home.reason,
      packet: { source_ip, destination_ip, protocol: proto, port: portNum }
    };
  }

  // The compartment boundary comes before every rule, as it does in compileFor.
  if ((await compartmentsConnected(organizationId, source_ip, destination_ip, sight)) === false) {
    return {
      verdict: 'DROP',
      matched_rule: null,
      reason: 'The two nodes are in different sub-networks that are not connected; no rule reaches across',
      packet: { source_ip, destination_ip, protocol: proto, port: portNum }
    };
  }

  for (const rule of rules) {
    if (!rule.enabled) continue;

    if (!concerns(rule, source_ip, destination_ip, unseen)) continue;

    // Check protocol
    const ruleProto = (rule.protocol || 'ALL').toUpperCase();
    if (ruleProto !== 'ALL' && proto !== 'ALL' && ruleProto !== proto) continue;

    // Check port range
    const ports = portRangeOf(rule);
    if (portNum < ports.start || portNum > ports.end) continue;

    if (rule.own) {
      return {
        verdict: 'ACCEPT',
        matched_rule: null,
        reason: 'No rule matched, and both devices belong to the same person',
        packet: { source_ip, destination_ip, protocol: proto, port: portNum }
      };
    }

    if (rule.pass) {
      return {
        verdict: 'DROP',
        matched_rule: null,
        reason: rule.description,
        packet: { source_ip, destination_ip, protocol: proto, port: portNum }
      };
    }

    // Match!
    return {
      verdict: rule.action,
      matched_rule: matchedRule(rule),
      reason: `Matched rule #${rule.priority} (${rule.id}): ${rule.action} ${rule.protocol} from ${endWords(rule, 'source')} to ${endWords(rule, 'destination')}`,
      packet: {
        source_ip,
        destination_ip,
        protocol: proto,
        port: portNum
      }
    };
  }

  // No rule matched. This mirrors compileFor through opensByDefault: an open default
  // holds until the first ACCEPT rule, and after that whatever no rule permits is
  // dropped. The simulator used to apply an open default even with ACCEPT rules in
  // place, and so reported traffic as permitted that nodes were dropping.
  const open = opensByDefault(rules, defaultPolicy);
  const verdict = open ? 'ACCEPT' : 'DROP';
  let reason;
  if (rules.length === 0) {
    reason = open
      ? 'No rules apply — organization default policy is OPEN (Permit)'
      : 'No rules apply — organization default policy is DENY (Drop)';
  } else if (open) {
    reason = 'No rule matched — the organization is OPEN and its rules only drop, so the default permits';
  } else {
    reason = 'No rule matched — DENY: once an ACCEPT rule exists, anything no rule permits is dropped';
  }
  return {
    verdict,
    matched_rule: null,
    reason,
    packet: {
      source_ip,
      destination_ip,
      protocol: proto,
      port: portNum
    }
  };
}

/**
 * Preview compiled policy for a node given an optional candidate rule.
 */
async function compilePreview(nodeId, candidateRule = null) {
  let normalized = null;
  if (candidateRule) {
    refusePortRange(candidateRule);
    const ports = portRangeOf(candidateRule);
    normalized = {
      id: candidateRule.id || 'candidate-preview',
      priority: Number(candidateRule.priority) || 100,
      ...(candidateRule.source_group_id
        ? { source_group_id: candidateRule.source_group_id }
        : { source_cidr: candidateRule.source_cidr || '0.0.0.0/0' }),
      ...(candidateRule.destination_group_id
        ? { destination_group_id: candidateRule.destination_group_id }
        : { destination_cidr: candidateRule.destination_cidr || '0.0.0.0/0' }),
      protocol: (candidateRule.protocol || 'ALL').toUpperCase(),
      port_start: ports.start,
      port_end: ports.end,
      action: (candidateRule.action || 'ACCEPT').toUpperCase(),
      enabled: candidateRule.enabled !== undefined ? Boolean(candidateRule.enabled) : true,
      description: candidateRule.description || 'Candidate preview rule'
    };
  }

  const compiled = await compileFor(nodeId, { candidateRule: normalized });
  return compiled ? { ...compiled, is_preview: true } : null;
}

/** The organisation a node belongs to, or null when the node is unknown. */
async function nodeOrganization(nodeId) {
  const self = await nodeScope(nodeId);
  return self ? self.organization_id : null;
}

module.exports = {
  parseCidr,
  cidrContains,
  covers,
  endOf,
  endWords,
  portRangeOf,
  invalidPortRange,
  getEpoch,
  bumpEpoch,
  bumpNetmap,
  listRules,
  withServices,
  listRulesForEditing,
  listRuleById,
  opensByDefault,
  createRule,
  updateRule,
  deleteRule,
  compilePolicyFor,
  compilePreview,
  byEvaluationOrder,
  nodeOrganization,
  simulatePacket
};
