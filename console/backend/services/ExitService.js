/**
 * Exit nodes for profile devices (ADR 0032, phase 1).
 *
 * A profile device with an exit sends all its traffic through the gateway, which lets its
 * internet-bound packets out either from its own host (the gateway is the exit) or to one
 * mesh node started as an exit. This module answers three questions for the routes and
 * the netmap builder:
 *
 *   - which nodes of an organisation may be chosen as an exit (exitCandidates);
 *   - who may choose (mayChooseExit, the IAM hook);
 *   - for one organisation, where each device's traffic leaves and which mesh exit each
 *     of its gateways routes 0.0.0.0/0 to (plan).
 *
 * A node is an exit only with its operator's consent: it registers as EXIT_BRIDGE or
 * HYBRID when started with -enable-exit, and the node itself refuses to dial for anyone
 * without that flag, whatever the netmap says.
 */
const { getPgPool } = require('../db/index');
const { administers } = require('../middleware/rbac');
const AclEngine = require('./AclEngine');
const ProfileGatewayService = require('./ProfileGatewayService');
const { normalisePublicKeyHex } = require('../utils/crypto');
const { NONE, hiddenNode } = require('./HiddenGroups');

const EXIT_ROLES = ['EXIT_BRIDGE', 'HYBRID'];
const DEFAULT_ORG = 'org-default';
const { MESH_DNS: EXIT_DNS } = require('../utils/meshNames');
const FULL_TUNNEL = ['0.0.0.0/0', '::/0'];
const OVERLAY_FIRST = AclEngine.parseCidr('100.64.0.0/10').first;
const OVERLAY_LAST = AclEngine.parseCidr('100.64.0.0/10').last;

const orgKey = (org) => org || DEFAULT_ORG;

/**
 * Exits an organisation's devices may use: its mesh nodes started as exits, without those hidden from `sight`. `chosen` is
 * the one that the asking device has already: it stays on its list, or the app would take it for switched off.
 */
async function exitCandidates(organizationId, { sight = NONE, chosen = null, client = getPgPool() } = {}) {
  const res = await client.query(
    `SELECT n.id, n.name, n.is_healthy, n.profile_gateway_endpoint IS NOT NULL AS is_gateway
       FROM nodes n
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND n.device_kind = 'mesh'
        AND n.role = ANY($2::text[]) AND n.is_quarantined = FALSE
        AND (n.id = $4 OR NOT ${hiddenNode('n', '$3')})
      ORDER BY (n.profile_gateway_endpoint IS NULL), n.name, n.id`,
    [orgKey(organizationId), EXIT_ROLES, sight, chosen]
  );
  return res.rows.map((r) => ({
    node_id: r.id,
    name: r.name,
    kind: r.is_gateway ? 'gateway' : 'node',
    online: Boolean(r.is_healthy)
  }));
}

/**
 * The IAM hook: may this user choose the exit of a device? Administrators always; the
 * device's owner when the organisation allows self-service. ADR 0030's
 * can(actor, 'devices.exit.set', device) replaces this function when IAM lands; every
 * caller goes through here so there is one place to change.
 */
async function mayChooseExit(user, organizationId, { ownerId = null } = {}, client = getPgPool()) {
  if (administers(user)) return true;
  if (ownerId !== null && ownerId !== user.id) return false;
  const res = await client.query('SELECT exit_self_service FROM organizations WHERE id = $1', [orgKey(organizationId)]);
  return Boolean(res.rows[0] && res.rows[0].exit_self_service);
}

async function selfService(organizationId, client = getPgPool()) {
  const res = await client.query('SELECT exit_self_service FROM organizations WHERE id = $1', [orgKey(organizationId)]);
  return Boolean(res.rows[0] && res.rows[0].exit_self_service);
}

function normaliseDestination(text) {
  const t = String(text || '').trim();
  if (!t || t === 'any' || t === '*') return '0.0.0.0/0';
  return t.includes('/') ? t : `${t}/32`;
}

/**
 * A device's internet rules: the organisation's enabled rules, in priority order, whose
 * source covers the device and whose destination reaches outside the overlay. A rule
 * that names only overlay addresses is mesh policy, compiled per peer as before.
 */
function internetRulesFrom(rules, deviceVip) {
  const out = [];
  for (const rule of rules) {
    // A group holds devices of the mesh, never something on the internet.
    if (rule.destination_group_id || !AclEngine.covers(rule, 'source', deviceVip)) continue;
    const range = AclEngine.parseCidr(rule.destination_cidr);
    if (!range) continue;
    if (range.first >= OVERLAY_FIRST && range.last <= OVERLAY_LAST) continue;
    const ports = AclEngine.portRangeOf(rule);
    out.push({
      cidr: normaliseDestination(rule.destination_cidr),
      protocol: String(rule.protocol || 'ALL').toUpperCase(),
      port_start: ports.start,
      port_end: ports.end,
      action: String(rule.action || 'DROP').toUpperCase() === 'ACCEPT' ? 'ACCEPT' : 'DROP'
    });
  }
  return out;
}

/**
 * Where each device of an organisation leaves.
 *
 * Returns { meshExitByGateway: Map(gatewayId -> meshExitId), devices: Map(deviceId ->
 * assignment) }. Each gateway holds one mesh exit it routes 0.0.0.0/0 and ::/0 to: the
 * lowest id among usable mesh exits chosen by the devices it serves. WireGuard routes by
 * destination only, so a gateway holds one default route; a device that chose another
 * mesh exit gets an exit its gateway cannot reach, and the gateway drops its internet
 * traffic (phase 1 limit, ADR 0032). An exit is `self` when it is the device's own gateway
 * (ProfileGatewayService decides which gateway serves a device).
 *
 * Only devices that can be served (key, 32-byte PSK, not revoked, not quarantined, a
 * gateway to serve them) are listed; the caller passes the revoked keys it already holds.
 */
async function plan(organizationId, revoked = new Set(), client = getPgPool()) {
  const org = orgKey(organizationId);
  const res = await client.query(
    `SELECT d.id, d.overlay_ipv4, d.overlay_ipv6, d.public_key, d.preshared_key, d.exit_allow_lan, d.gateway_node_id,
            e.id AS exit_id, e.role AS exit_role, e.is_healthy AS exit_healthy,
            e.is_quarantined AS exit_quarantined, e.device_kind AS exit_kind
       FROM nodes d
       JOIN nodes e ON e.id = d.exit_node_id
      WHERE d.device_kind = 'profile' AND d.is_quarantined = FALSE
        AND COALESCE(d.organization_id, '${DEFAULT_ORG}') = $1
        AND COALESCE(e.organization_id, '${DEFAULT_ORG}') = $1
      ORDER BY d.id`,
    [org]
  );
  const served = await ProfileGatewayService.resolver(org, client);
  const rules = res.rows.length > 0 ? await AclEngine.listRules(org) : [];

  const devices = new Map();
  const meshExitByGateway = new Map();
  for (const row of res.rows) {
    const key = normalisePublicKeyHex(row.public_key);
    const psk = Buffer.from(String(row.preshared_key || ''), 'base64');
    if (!key || revoked.has(key.toLowerCase()) || psk.length !== 32) continue;
    const gatewayId = served.of(row.gateway_node_id);
    if (!gatewayId) continue;
    const ips = [];
    if (row.overlay_ipv4) ips.push(`${row.overlay_ipv4}/32`);
    if (row.overlay_ipv6) ips.push(`${row.overlay_ipv6}/128`);
    const isGatewayExit = row.exit_id === gatewayId;
    const usableMesh =
      !isGatewayExit &&
      row.exit_kind === 'mesh' &&
      EXIT_ROLES.includes(row.exit_role) &&
      row.exit_healthy &&
      !row.exit_quarantined;
    const current = meshExitByGateway.get(gatewayId);
    if (usableMesh && (current === undefined || String(row.exit_id) < String(current))) {
      meshExitByGateway.set(gatewayId, row.exit_id);
    }
    devices.set(row.id, {
      device_id: row.id,
      gateway_id: gatewayId,
      exit_node_id: row.exit_id,
      via: isGatewayExit ? 'self' : 'mesh',
      allow_lan: Boolean(row.exit_allow_lan),
      ips,
      internet_rules: internetRulesFrom(rules, row.overlay_ipv4)
    });
  }
  return { meshExitByGateway, devices };
}

/**
 * App devices that chose a mesh exit (ADR 0032 addendum). An app device is a direct client of its exit:
 * no gateway is in the path, so the exit lists the device as a peer and as an exit client, and the device
 * lists the exit as a peer that routes everything.
 *
 * A choice counts only while it can still be made: the exit is a usable mesh exit of the organisation (an
 * exit role, not quarantined), the device is not quarantined, its latest app session is not revoked, and
 * its person is an administrator or the organisation lets devices' owners choose (the permission profile
 * devices have). A person who loses the right loses the full tunnel at the next netmap. Health is not
 * required: an exit that stopped answering leaves peers like any unhealthy node, and the app, which
 * remembers its choice, fails closed.
 */
async function appChoices(organizationId, revoked = new Set(), client = getPgPool()) {
  const res = await client.query(
    `SELECT d.id, d.overlay_ipv4, d.overlay_ipv6, d.public_key, d.exit_node_id,
            u.role AS user_role, o.exit_self_service
       FROM nodes d
       JOIN LATERAL (
              SELECT s.user_id FROM app_sessions s
               WHERE s.node_id = d.id AND s.revoked_at IS NULL
               ORDER BY s.created_at DESC LIMIT 1
            ) s ON TRUE
       JOIN users u ON u.id = s.user_id
       JOIN nodes e ON e.id = d.exit_node_id
       LEFT JOIN organizations o ON o.id = COALESCE(d.organization_id, '${DEFAULT_ORG}')
      WHERE d.device_kind = 'mesh' AND d.exit_node_id IS NOT NULL AND d.is_quarantined = FALSE
        AND COALESCE(d.organization_id, '${DEFAULT_ORG}') = $1
        AND COALESCE(e.organization_id, '${DEFAULT_ORG}') = $1
        AND e.device_kind = 'mesh' AND e.role = ANY($2::text[]) AND e.is_quarantined = FALSE
      ORDER BY d.id`,
    [orgKey(organizationId), EXIT_ROLES]
  );
  const rules = res.rows.length > 0 ? await AclEngine.listRules(orgKey(organizationId)) : [];
  const out = [];
  for (const row of res.rows) {
    const key = normalisePublicKeyHex(row.public_key);
    if (!key || revoked.has(key.toLowerCase())) continue;
    const mayChoose = row.user_role === 'admin' || row.user_role === 'super-admin' || Boolean(row.exit_self_service);
    if (!mayChoose) continue;
    const ips = [];
    if (row.overlay_ipv4) ips.push(`${row.overlay_ipv4}/32`);
    if (row.overlay_ipv6) ips.push(`${row.overlay_ipv6}/128`);
    out.push({
      device_id: row.id,
      exit_id: row.exit_node_id,
      ips,
      internet_rules: internetRulesFrom(rules, row.overlay_ipv4)
    });
  }
  return out;
}

/** The exit an app device is to route everything through, or null. */
async function appExitOf(nodeId, organizationId, revoked, client = getPgPool()) {
  const choice = (await appChoices(organizationId, revoked, client)).find((c) => c.device_id === nodeId);
  return choice ? choice.exit_id : null;
}

/** The `exit_clients` entries a mesh exit gets for the app devices that chose it. */
async function appClientsOf(exitId, organizationId, revoked, client = getPgPool()) {
  return (await appChoices(organizationId, revoked, client))
    .filter((c) => c.exit_id === exitId)
    .map((c) => {
      const entry = { node_id: c.device_id, allowed_ips: c.ips };
      if (c.internet_rules.length > 0) entry.internet_rules = c.internet_rules;
      return entry;
    });
}

/** The `exit` object of a device entry in the gateway's netmap. */
function exitEntry(assignment) {
  const entry = { via: assignment.via, node_id: assignment.exit_node_id };
  if (assignment.allow_lan) entry.allow_lan = true;
  if (assignment.internet_rules.length > 0) entry.internet_rules = assignment.internet_rules;
  return entry;
}

/** The `exit_clients` of the mesh exit's netmap: devices that leave through it. */
function exitClientsOf(nodeId, exitPlan) {
  if (!exitPlan) return [];
  const out = [];
  for (const a of exitPlan.devices.values()) {
    // Only devices whose gateway actually routes to this exit leave through it.
    if (a.via !== 'mesh' || a.exit_node_id !== nodeId) continue;
    if (exitPlan.meshExitByGateway.get(a.gateway_id) !== nodeId) continue;
    const c = { node_id: a.device_id, allowed_ips: a.ips };
    if (a.allow_lan) c.allow_lan = true;
    if (a.internet_rules.length > 0) c.internet_rules = a.internet_rules;
    out.push(c);
  }
  return out;
}

module.exports = {
  EXIT_ROLES,
  EXIT_DNS,
  FULL_TUNNEL,
  exitCandidates,
  mayChooseExit,
  selfService,
  internetRulesFrom,
  plan,
  exitEntry,
  exitClientsOf,
  appChoices,
  appExitOf,
  appClientsOf
};
