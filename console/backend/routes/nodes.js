const express = require('express');
const { readPageParams, pageEnvelope } = require('../utils/pagination');
const router = express.Router();
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const { authenticateToken } = require('../middleware/auth');
const { logAuditEvent } = require('../utils/audit');
const { isAdministrator, manualReason, revocationReason, ADMISSION_WAIT_REASONS } = require('../utils/quarantine');
const {
  allocateNextVip,
  generateCurve25519Keypair,
  normalisePublicKeyHex,
  publicKeyForms
} = require('../utils/crypto');
const { broadcastNodeEvent } = require('../services/TopologySync');
const { derivePostureStatus } = require('../utils/posture');
const { bumpNetmap } = require('../services/AclEngine');
const NodeCredentialService = require('../services/NodeCredentialService');
const RevocationEngine = require('../services/RevocationEngine');
const { resolveUserOrg } = require('../middleware/rbac');
const EnrollmentService = require('../services/EnrollmentService');
const NativeTelemetry = require('../services/NativeTelemetry');
const ProfileHandshake = require('../services/ProfileHandshake');
const ClientTransport = require('../services/ClientTransport');
const { resolveMetricsScope, nodeVisibility } = require('../services/FleetVisibility');
const { validateEndpoints } = require('../services/NetmapService');
const NodeLocation = require('../services/NodeLocation');
const { INVALID_NAME, parseDeviceName, lockNames, isNameTaken, firstFreeName } = require('../utils/deviceName');
const { slugLabel, effectiveSearchDomain } = require('../utils/meshNames');
const DevicePersonService = require('../services/DevicePersonService');
const NodeLive = require('../services/NodeLive');
const ProbeService = require('../services/ProbeService');
const DeviceAdmission = require('../services/DeviceAdmission');
const KeyRotation = require('../services/KeyRotation');
const RouterPort = require('../services/RouterPort');
const ModuleLoader = require('../services/ModuleLoader');
const { IS_A_PASS } = require('../services/Passes');

const VALID_ROLES = ['CLIENT_ORIGIN', 'EXIT_BRIDGE', 'HYBRID', 'RELAY'];
// Organisation roles that decide what a node is for the rest of the mesh.
const NODE_ADMIN_ROLES = ['owner', 'admin', 'network_admin'];

/**
 * A node's role, latency, health and status decide whether other nodes route
 * their traffic through it and whether it is quarantined. Only the people who
 * run the organisation may change them; the platform super-admin always may.
 */
function canAdministerNodes(user, orgRole = user.org_role || user.role) {
  return user.role === 'super-admin' || NODE_ADMIN_ROLES.includes(orgRole);
}

function refusePrivileged(res) {
  return res.status(403).json({ error: 'Forbidden: only an organisation administrator can change this' });
}

/** Answers the request and returns true when the organisation has the onion module off. */
async function refuseOnion(organizationId, res) {
  if (await ModuleLoader.isModuleEnabledForOrg(organizationId || 'org-default', 'onion')) return false;
  res.status(403).json({ error: 'onion routing is disabled for this organization' });
  return true;
}

router.use(authenticateToken);
router.use(resolveUserOrg);

function parseJsonField(val, defaultVal = {}) {
  if (!val) return defaultVal;
  if (typeof val === 'object' && val !== null) return val;
  try {
    const parsed = JSON.parse(val);
    if (typeof parsed === 'object' && parsed !== null) return parsed;
    return defaultVal;
  } catch (e) {
    return defaultVal;
  }
}

/**
 * SHA-256 of the 32 key bytes, in groups of four hex digits: what an administrator compares with the
 * fingerprint the device itself prints before approving it (`control.KeyFingerprint`).
 */
function keyFingerprint(publicKey) {
  const hex = normalisePublicKeyHex(publicKey);
  if (!hex) return null;
  const digest = crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
  return digest.slice(0, 32).match(/.{4}/g).join('-');
}

async function formatNode(row, telemetry, viewer) {
  if (!row) return null;
  const observation = telemetry ||
    (await NativeTelemetry.readForNodes([row])).nodes[0] || {
      node_id: row.id,
      version: null,
      source: null,
      status: 'unknown',
      received_at: null,
      sequence: null,
      counter_epoch: null,
      generation: null,
      traffic_available: false,
      rx_bytes: null,
      tx_bytes: null,
      memory_runtime_sys_bytes: null,
      memory_usage_pct: null
    };
  const fresh = observation?.status === 'fresh';
  // Telemetry columns are written only by heartbeats; a row without one holds column defaults.
  const reported = row.last_heartbeat != null;
  const isQuarantined = Boolean(row.is_quarantined);
  const isExit = row.role === 'EXIT_BRIDGE';
  const onionEnabled = Boolean(row.onion_routing_enabled);
  const killSwitch = Boolean(row.kill_switch_enabled);

  const endpoints = parseJsonField(row.endpoints, []);
  const posture = parseJsonField(row.posture_checks, {});
  const metadata = parseJsonField(row.metadata, {});

  return {
    id: row.id,
    user_id: row.user_id,
    // For whoever added it with a store app: whether they said that nobody else uses it (routes/devices.js), null when
    // an administrator said whose it is and it is no longer for them to say; and how it connects, so that making its
    // access again keeps that.
    ...(viewer && row.device_kind === 'profile' && row.user_id === viewer.id
      ? {
          only_me: row.person_source === 'assigned' ? null : row.person_user_id === viewer.id,
          access_method: row.access_method,
          exit_node_id: row.exit_node_id
        }
      : {}),
    // Who uses it, for whoever may block or remove people: a block goes by this and not by who prepared the device.
    ...(viewer && (viewer.role === 'super-admin' || ['owner', 'admin'].includes(viewer.org_role))
      ? { person_user_id: row.person_user_id || null }
      : {}),
    organization_id: row.organization_id || 'org-default',
    compartment_id: row.compartment_id || null,
    // A pass for a visitor (ADR 0090): when it ends. Null for every other device.
    pass_ends_at: row.pass_ends_at || null,
    name: row.name,
    public_key: row.public_key,
    overlay_ipv4: row.overlay_ipv4,
    overlay_ipv6: row.overlay_ipv6,
    role: row.role,
    ip_class: row.ip_class,
    // Unknown is null, never a default country (ADR 0042). The caller's route has already
    // decided the reader may see the device; location_source says who stated the value.
    country_code: row.country_code || null,
    city: row.city || '',
    latitude: row.latitude === null || row.latitude === undefined ? null : Number(row.latitude),
    longitude: row.longitude === null || row.longitude === undefined ? null : Number(row.longitude),
    location_source:
      row.location_source && NodeLocation.SOURCES.includes(row.location_source) ? row.location_source : null,
    asn: Number(row.asn) || 0,
    endpoints: Array.isArray(endpoints) ? endpoints : [],
    onion_routing_enabled: onionEnabled,
    onion_hops: onionEnabled ? (row.onion_hops > 0 ? row.onion_hops : 3) : 0,
    kill_switch_enabled: killSwitch,
    is_healthy: Boolean(row.is_healthy),
    is_quarantined: isQuarantined,
    quarantine_reason: row.quarantine_reason || null,
    // Why the device is not admitted (ADR 0045): pending_approval, key_expired, rejected; null when it is.
    admission_hold: row.admission_hold || null,
    key_expires_at: row.key_expires_at ? new Date(row.key_expires_at).toISOString() : null,
    key_auto_renew: Boolean(row.key_auto_renew),
    key_lifetime_days: row.key_lifetime_days || null,
    key_fingerprint: keyFingerprint(row.public_key),
    key_rotated_at: row.key_rotated_at ? new Date(row.key_rotated_at).toISOString() : null,
    key_rotation_requested: Boolean(row.key_rotation_requested_at),
    key_rotation_supported: KeyRotation.obstacle(row) === null,
    is_exit_node: isExit,
    risk_score: Number(row.risk_score) || 0,
    status: isQuarantined ? 'quarantined' : row.is_healthy ? 'active' : 'degraded',
    // The columns default to 0 and 100, and the heartbeat writes 0 for a round trip the node
    // did not measure (services/HeartbeatBuffer.js). Stats already treats 0 as "no value"
    // (routes/stats.js), so 0 is "not measured" here; a row with no heartbeat has measured nothing.
    //
    // This is the gateway's HTTP heartbeat round trip to the console (the link with the
    // console), not how fast the device answers: that is rtt_ms below (ADR 0042).
    latency_ms: Number(row.latency_ms) > 0 ? Number(row.latency_ms) : null,
    console_link_ms: Number(row.latency_ms) > 0 ? Number(row.latency_ms) : null,
    // A ping the serving gateway sent through the tunnel: value, when, and how. rtt_ms is
    // null with rtt_measured_at set when the device did not reply; both null when no ping
    // was ever sent (or the device is not one a gateway pings).
    rtt_ms: row.rtt_ms === null || row.rtt_ms === undefined ? null : Number(row.rtt_ms),
    rtt_measured_at: row.rtt_measured_at ? new Date(row.rtt_measured_at).toISOString() : null,
    rtt_method: row.rtt_method || null,
    // The device's own word about its connection (app devices): the method, why UDP was left and whether
    // its exit answers. Only its owner and administrators see it; null for everyone else, and when stale.
    client_transport: ClientTransport.canSee(viewer, row) ? ClientTransport.view(row) : null,
    jitter_ms: null,
    tx_bytes: fresh && observation.traffic_available ? observation.tx_bytes : null,
    rx_bytes: fresh && observation.traffic_available ? observation.rx_bytes : null,
    cpu_usage_pct: reported && row.cpu_usage_pct != null ? Number(row.cpu_usage_pct) : null,
    memory_usage_pct: null,
    memory_runtime_sys_bytes: fresh ? observation.memory_runtime_sys_bytes : null,
    native_telemetry: observation,
    battery_pct: reported && row.battery_pct != null ? Number(row.battery_pct) : null,
    posture,
    posture_checks: posture,
    posture_status: derivePostureStatus(posture),
    metadata,
    transport: row.transport || 'wireguard',
    stealth_config:
      typeof row.stealth_config === 'string' ? JSON.parse(row.stealth_config) : row.stealth_config || null,
    daita_mode: row.daita_mode || 'off',
    dns_name: row.dns_name || null,
    last_heartbeat: row.last_heartbeat,
    last_seen_at: row.last_seen_at || row.last_heartbeat || null,
    device_kind: row.device_kind || 'mesh',
    // The home networks whose things it may open for others (ADR 0058).
    lan_networks: row.lan_networks || [],
    lan_whole: Boolean(row.lan_whole),
    // Whether its tunnels can combine X25519 with ML-KEM (ADR 0050).
    hybrid_handshake: (row.node_capabilities || []).includes('hybrid-kex-v1'),
    lan_wakes: (row.node_capabilities || []).includes('lan-wake-v1'),
    router_port: RouterPort.view(row),
    profile_gateway_endpoint: row.profile_gateway_endpoint || null,
    is_profile_gateway: Boolean(row.profile_gateway_endpoint),
    is_default_profile_gateway: Boolean(row.profile_gateway_endpoint && row.is_default_profile_gateway),
    // The gateway assigned to a profile device (migration 051); null for a mesh node.
    gateway_node_id: row.device_kind === 'profile' ? row.gateway_node_id || null : null,
    // A profile device never heartbeats; its gateway reports its last WireGuard handshake
    // (services/ProfileHandshake.js). A mesh node is judged by its own heartbeat: null.
    last_handshake_at:
      row.device_kind === 'profile' && row.last_handshake_at ? new Date(row.last_handshake_at).toISOString() : null,
    handshake_status: row.device_kind === 'profile' ? ProfileHandshake.status(row.last_handshake_at) : null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

/**
 * Validates whether the user can access/modify a node according to RBAC and tenant isolation.
 * Cross-tenant access returns 404 (eliminating existence oracle leaks).
 * Auditors receive 403 on mutating requests.
 */
function verifyNodeAccess(node, user, isMutating = false) {
  if (!node) return { error: 404, message: 'Node not found' };

  if (user.role === 'super-admin') {
    return { ok: true };
  }

  const userOrgId = user.organization_id || 'org-default';
  const nodeOrgId = node.organization_id || 'org-default';

  // Cross-tenant access MUST return 404, never 403 (prevent existence oracle)
  if (nodeOrgId !== userOrgId) {
    return { error: 404, message: 'Node not found' };
  }

  const orgRole = user.org_role || user.role || 'member';

  // Auditor / viewer is strictly read-only
  if (isMutating && (orgRole === 'auditor' || orgRole === 'viewer')) {
    return { error: 403, message: 'Forbidden: read-only role cannot mutate node' };
  }

  const isPrivileged = ['owner', 'admin', 'network_admin'].includes(orgRole);
  if (isPrivileged) {
    return { ok: true };
  }

  // Auditor can read
  if (!isMutating && (orgRole === 'auditor' || orgRole === 'viewer')) {
    return { ok: true };
  }

  // Regular member can only access their own node
  if (node.user_id === user.id) {
    if (isMutating && DevicePersonService.givenToAnother(node, user)) {
      return { error: 403, message: 'This device belongs to another person now: an administrator can change it' };
    }
    return { ok: true };
  }

  return { error: 404, message: 'Node not found' };
}

/** What may still be done with a pass (ADR 0090): it is renamed, looked at, blocked and removed. */
function fitsAPass({ method, path, body }) {
  if (method === 'DELETE') return path === '/';
  if (method === 'PUT') return path === '/' && Object.keys(body || {}).every((field) => field === 'name');
  if (path === '/action') return ['ping', 'quarantine', 'lift_quarantine'].includes(body?.action);
  return ['/probe', '/revoke', '/quarantine', '/unquarantine'].includes(path);
}

router.use('/:id', async (req, res, next) => {
  try {
    if (['GET', 'HEAD'].includes(req.method) || fitsAPass(req)) return next();
    const { rows } = await getPgPool().query('SELECT * FROM nodes WHERE id = $1 AND pass_ends_at IS NOT NULL', [
      req.params.id
    ]);
    // Whoever may not know of the device gets the answer of the route.
    if (rows.length === 0 || !verifyNodeAccess(rows[0], req.user, true).ok) return next();
    return res.status(409).json(IS_A_PASS);
  } catch (err) {
    return next(err);
  }
});

// 1. List Nodes (Scoped by Super-Admin, Organization, vs Regular Member)
router.get('/', async (req, res, next) => {
  try {
    const { limit, offset } = readPageParams(req);
    const pool = getPgPool();
    const accessTier = req.user.compartment_access || req.user.access_tier || 'standard';
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const visible = nodeVisibility(accessTier, scope);
    const countRes = await pool.query(
      `SELECT count(*)::int AS n FROM nodes n ${visible.join} WHERE ${visible.where}`,
      visible.params
    );
    const result = await pool.query(
      `SELECT n.* FROM nodes n ${visible.join} WHERE ${visible.where}
       ORDER BY n.created_at ASC,n.id ASC LIMIT $${visible.params.length + 1} OFFSET $${visible.params.length + 2}`,
      [...visible.params, limit, offset]
    );
    const total = countRes.rows[0].n;
    const snapshots = await NativeTelemetry.readForNodes(result.rows);
    const byId = new Map(snapshots.nodes.map((node) => [node.node_id, node]));
    const nodes = await Promise.all(result.rows.map((row) => formatNode(row, byId.get(row.id), req.user)));
    return res.status(200).json({ nodes, ...pageEnvelope({ items: nodes, total, limit, offset }) });
  } catch (err) {
    next(err);
  }
});

// 2. Create Node (with VIP allocation, PostGIS point, and kill_switch_enabled)
router.post('/', async (req, res, next) => {
  try {
    const {
      name,
      role,
      country_code,
      public_key,
      ip_class,
      city,
      asn,
      onion_routing_enabled,
      onion_hops,
      kill_switch_enabled,
      endpoints,
      latitude,
      longitude,
      metadata
    } = req.body || {};

    if (!name) return res.status(400).json({ error: 'Missing node name' });
    const givenName = parseDeviceName(name);
    if (!givenName) return res.status(400).json(INVALID_NAME);

    if (role !== undefined && role !== null && !VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: `role must be one of ${VALID_ROLES.join(', ')}` });
    }
    if (endpoints !== undefined && !Array.isArray(endpoints)) {
      return res.status(400).json({ error: 'endpoints must be a list of ip:port' });
    }
    if (validateEndpoints(endpoints).rejected.length > 0) {
      return res.status(400).json({ error: 'endpoints must be public ip:port addresses' });
    }
    const wantsPrivileged =
      (role !== undefined && role !== null && role !== 'CLIENT_ORIGIN') ||
      ['latency_ms', 'is_healthy', 'status', 'is_quarantined', 'country_code', 'latitude', 'longitude'].some(
        (field) => req.body[field] !== undefined && req.body[field] !== null
      );
    // Where a device is can be stated only by the people who run the organisation, and
    // only as a real country; there is no default (ADR 0042).
    let statedCountry = null;
    if (country_code !== undefined && country_code !== null && country_code !== '') {
      statedCountry = NodeLocation.parseCountry(country_code);
      if (!statedCountry) return res.status(400).json({ error: 'country_code must be a two-letter ISO 3166-1 code' });
    }
    let statedCoordinates = null;
    if ((latitude !== undefined && latitude !== null) || (longitude !== undefined && longitude !== null)) {
      statedCoordinates = NodeLocation.parseCoordinates(latitude, longitude);
      if (!statedCoordinates) {
        return res.status(400).json({ error: 'latitude and longitude must be stated together and be in range' });
      }
    }

    let finalPubKey = public_key;
    if (!finalPubKey) {
      const kp = generateCurve25519Keypair();
      finalPubKey = kp.publicKeyBase64;
    } else if (typeof finalPubKey !== 'string' || publicKeyForms(finalPubKey).length === 0) {
      return res.status(400).json({ error: 'public_key must be a 32-byte key in hex or base64' });
    }

    const VALID_IP_CLASSES = ['RESIDENTIAL', 'MOBILE_5G', 'DATACENTER', 'UNKNOWN'];

    const nodeRole = role === undefined || role === null ? 'CLIENT_ORIGIN' : role;
    const nodeIpClass = ip_class && VALID_IP_CLASSES.includes(ip_class) ? ip_class : 'UNKNOWN';
    const onionRouting = onion_routing_enabled !== undefined ? Boolean(onion_routing_enabled) : Number(onion_hops) > 0;
    const hops = onionRouting ? (Number(onion_hops) > 0 ? Number(onion_hops) : 3) : 0;
    // Asked before the transaction: under its lock nothing may wait for a second connection.
    if (onionRouting && (await refuseOnion(req.sessionAuthority.organizationIdAtIssue, res))) return;
    const killSwitch = Boolean(kill_switch_enabled);
    const endpointsArray = Array.isArray(endpoints) ? endpoints : [];
    const nodeId = `svrn-node-${crypto.randomBytes(4).toString('hex')}`;
    const createdNode = await EnrollmentService.transaction(async (client, afterCommit) => {
      const actor = await EnrollmentService.authorizeConsole(
        client,
        req.user,
        req.sessionAuthority.organizationIdAtIssue
      );
      const orgId = actor.organization_id;
      if (wantsPrivileged && !canAdministerNodes(actor, actor.org_role)) {
        throw EnrollmentService.denied(403, 'Forbidden: only an organisation administrator can change this');
      }
      // The same key in another spelling is the same key: one node's key must not be
      // registrable twice, or the netmap would carry it twice.
      const existingKey = await client.query('SELECT id FROM nodes WHERE public_key = ANY($1::text[])', [
        publicKeyForms(finalPubKey)
      ]);
      if (existingKey.rows.length > 0) {
        throw EnrollmentService.denied(409, 'Public key already registered');
      }
      if (await KeyRotation.retiredFrom(normalisePublicKeyHex(finalPubKey), client)) {
        throw EnrollmentService.denied(409, 'Public key was replaced and cannot be used again');
      }

      const freeName = await firstFreeName(client, { organizationId: orgId, name: givenName, exceptId: nodeId });
      const { overlayIpv4, overlayIpv6 } = await allocateNextVip(client);

      const lat = statedCoordinates ? statedCoordinates.latitude : null;
      const lon = statedCoordinates ? statedCoordinates.longitude : null;
      const source = statedCountry || statedCoordinates ? 'declared' : null;

      await client.query(
        `
      INSERT INTO nodes (
        id, user_id, organization_id, name, public_key, overlay_ipv4, overlay_ipv6,
        role, ip_class, country_code, city, asn, endpoints,
        onion_routing_enabled, onion_hops, kill_switch_enabled, is_healthy, is_quarantined, latency_ms,
        longitude, latitude, metadata, location_source
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13::jsonb,
        $14, $15, $16, TRUE, FALSE, 0,
        $17, $18, $19::jsonb, $20
      )
    `,
        [
          nodeId,
          actor.id,
          orgId,
          freeName,
          finalPubKey,
          overlayIpv4,
          overlayIpv6,
          nodeRole,
          nodeIpClass,
          statedCountry,
          city || '',
          asn || 0,
          JSON.stringify(endpointsArray),
          onionRouting,
          hops,
          killSwitch,
          lon,
          lat,
          JSON.stringify(metadata || {}),
          source
        ]
      );

      const createdRes = await client.query('SELECT * FROM nodes WHERE id = $1', [nodeId]);
      const createdNode = await formatNode(createdRes.rows[0], undefined, req.user);

      // An added node has to appear in peer maps immediately.
      await bumpNetmap(client);

      afterCommit.push(() =>
        logAuditEvent({
          eventType: 'NODE_CREATE',
          organizationId: orgId,
          severity: 'info',
          actorUserId: actor.id,
          actorUsername: actor.username,
          targetId: nodeId,
          targetType: 'node',
          message: `Node ${createdNode.name} (${nodeId}) created by ${actor.username} in org ${orgId}`,
          ipAddress: req.ip
        })
      );

      afterCommit.push(() => broadcastNodeEvent('NODE_REGISTER', createdNode, actor));
      return createdNode;
    });

    return res.status(201).json({ node: createdNode });
  } catch (err) {
    next(err);
  }
});

// 3. Get Node By ID
router.get('/:id', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const tier = req.user.compartment_access || req.user.access_tier || 'standard';
    const visible = nodeVisibility(tier, scope, 1);
    const resNode = await pool.query(`SELECT n.* FROM nodes n ${visible.join} WHERE n.id=$1 AND ${visible.where}`, [
      req.params.id,
      ...visible.params
    ]);
    const node = resNode.rows[0] || null;

    if (!node) return res.status(404).json({ error: 'Node not found' });
    return res.status(200).json({ node: await formatNode(node, undefined, req.user) });
  } catch (err) {
    next(err);
  }
});

// 3b. State where a device is (ADR 0042). Owner/admin only, a real ISO country, audited.
// `{ country_code: null }` clears it back to unknown. Nothing else writes a 'declared' value.
router.put('/:id/location', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const existing = (await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id])).rows[0] || null;
    const access = verifyNodeAccess(existing, req.user, true);
    if (!access.ok) return res.status(access.error).json({ error: access.message });
    if (!NodeLocation.canDeclare(req.user)) return refusePrivileged(res);

    const body = req.body || {};
    if (!Object.prototype.hasOwnProperty.call(body, 'country_code')) {
      return res.status(400).json({ error: 'country_code is required (null clears it)' });
    }
    let country = null;
    if (body.country_code !== null) {
      country = NodeLocation.parseCountry(body.country_code);
      if (!country) return res.status(400).json({ error: 'country_code must be a two-letter ISO 3166-1 code' });
    }
    const city = typeof body.city === 'string' ? body.city.trim().slice(0, 128) : null;

    await pool.query(
      `UPDATE nodes SET country_code = $2::text,
              location_source = $3::text,
              city = COALESCE($4, city),
              latitude = CASE WHEN $2::text IS NULL THEN NULL ELSE latitude END,
              longitude = CASE WHEN $2::text IS NULL THEN NULL ELSE longitude END,
              updated_at = NOW()
        WHERE id = $1`,
      [existing.id, country, country ? 'declared' : null, country ? city : '']
    );
    await logAuditEvent({
      eventType: 'NODE_LOCATION_SET',
      organizationId: existing.organization_id || 'org-default',
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: existing.id,
      targetType: 'node',
      message: country
        ? `Location of ${existing.id} declared as ${country} by ${req.user.username}`
        : `Location of ${existing.id} cleared by ${req.user.username}`,
      ipAddress: req.ip,
      metadata: { previous: existing.country_code || null, current: country, source: country ? 'declared' : null }
    });
    NodeLive.notifyNodeUpdated(existing.id, { immediate: true });
    const fresh = (await pool.query('SELECT * FROM nodes WHERE id = $1', [existing.id])).rows[0];
    return res.status(200).json({ node: await formatNode(fresh, undefined, req.user) });
  } catch (err) {
    next(err);
  }
});

// 3b-2. The person behind a device (migration 065), for services on the mesh that map callers to people. An
// administrator's decision: whoever makes it can give a device somebody's files. So not a network administrator's,
// who runs the mesh and not the accounts.
/** The device whose person the caller may decide, or null once the refusal has been sent. */
async function deviceForPerson(req, res) {
  const node = (await getPgPool().query('SELECT * FROM nodes WHERE id = $1', [req.params.id])).rows[0] || null;
  const access = verifyNodeAccess(node, req.user, true);
  if (!access.ok) {
    res.status(access.error).json({ error: access.message });
    return null;
  }
  if (req.user.role !== 'super-admin' && !['owner', 'admin'].includes(req.user.org_role || req.user.role)) {
    refusePrivileged(res);
    return null;
  }
  return node;
}

router.get('/:id/person', async (req, res, next) => {
  try {
    const node = await deviceForPerson(req, res);
    if (!node) return;
    return res.status(200).json(await DevicePersonService.describe(node.id, node.organization_id));
  } catch (err) {
    next(err);
  }
});

router.put('/:id/person', async (req, res, next) => {
  try {
    const existing = await deviceForPerson(req, res);
    if (!existing) return;

    const { user_id: userId, signed_in: signedIn = false } = req.body || {};
    if (
      (userId !== null && (typeof userId !== 'string' || !userId)) ||
      typeof signedIn !== 'boolean' ||
      (signedIn && userId !== null)
    ) {
      return res
        .status(400)
        .json({ error: 'user_id is required (null means nobody, or whoever signs in on it with signed_in: true)' });
    }
    if (!(await DevicePersonService.assign(existing.id, existing.organization_id, userId, { signedIn }))) {
      return res.status(400).json({ error: "the person must be an active member of the device's organisation" });
    }
    await logAuditEvent({
      eventType: 'NODE_PERSON_SET',
      organizationId: existing.organization_id || 'org-default',
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: existing.id,
      targetType: 'node',
      message: userId
        ? `${req.user.username} named ${userId} as the person of ${existing.id}`
        : signedIn
          ? `${req.user.username} left the person of ${existing.id} to who signs in on it`
          : `${req.user.username} made ${existing.id} nobody's`,
      ipAddress: req.ip,
      metadata: { previous: existing.person_user_id, current: userId, signed_in: signedIn }
    });
    return res.status(200).json({ node_id: existing.id, person_user_id: userId });
  } catch (err) {
    next(err);
  }
});

// 3c. The connection test (ADR 0042): ask the serving gateway to ping the device now, and
// read the answer. The device's owner or an organisation administrator only.
router.post('/:id/probe', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const node = (await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id])).rows[0] || null;
    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) return res.status(access.error).json({ error: access.message });
    const outcome = await ProbeService.request(node, req.user);
    return res.status(outcome.http).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/probe/:requestId', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const node = (await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id])).rows[0] || null;
    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) return res.status(access.error).json({ error: access.message });
    const result = await ProbeService.read(req.params.requestId, node.id);
    if (!result) return res.status(404).json({ error: 'Probe request not found' });
    return res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * Two devices with one name cannot be told apart in a rule, and a mesh node's name in the
 * network (its DNS label) is made from it. Checked and written under one lock; false, and
 * nothing written, when another device has the name. That can be a device the caller does not
 * see: names are the organisation's mesh names, which every device of it can look up anyway.
 */
async function updateUnlessNamed(pool, node, name, statement, params) {
  const organizationId = node.organization_id;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockNames(client, organizationId);
    const taken = await isNameTaken(client, { organizationId, name, exceptId: node.id });
    if (!taken) await client.query(statement, params);
    await client.query(taken ? 'ROLLBACK' : 'COMMIT');
    return !taken;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// 4. Update Node
router.put('/:id', async (req, res, next) => {
  try {
    if (!req.body || Object.keys(req.body).length === 0) {
      return res.status(400).json({ error: 'Missing update body' });
    }

    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const existing = nodeRes.rows[0] || null;

    const access = verifyNodeAccess(existing, req.user, true);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }

    if (req.body.role !== undefined && !VALID_ROLES.includes(req.body.role)) {
      return res.status(400).json({ error: `role must be one of ${VALID_ROLES.join(', ')}` });
    }
    const touchesPrivileged =
      (req.body.role !== undefined && req.body.role !== 'CLIENT_ORIGIN') ||
      ['latency_ms', 'is_healthy', 'status'].some((field) => req.body[field] !== undefined);
    if (touchesPrivileged && !canAdministerNodes(req.user)) {
      return refusePrivileged(res);
    }
    if (req.body.status === 'active' && refuseHeld(existing, res)) return;

    let name = null;
    if (req.body.name !== undefined) {
      name = parseDeviceName(req.body.name);
      if (!name) {
        return res.status(400).json(INVALID_NAME);
      }
    }
    const renamed = name !== null && name !== existing.name;

    const { onion_routing_enabled: onion = Number(req.body.onion_hops) > 0 } = req.body;
    if (onion && !existing.onion_routing_enabled && (await refuseOnion(existing.organization_id, res))) return;

    const updates = [];
    const params = [];
    let pIdx = 1;

    if (renamed) {
      updates.push(`name = $${pIdx++}`);
      params.push(name);
    }
    if (req.body.latency_ms !== undefined) {
      updates.push(`latency_ms = $${pIdx++}`);
      params.push(Number(req.body.latency_ms));
    }
    if (req.body.is_healthy !== undefined) {
      updates.push(`is_healthy = $${pIdx++}`);
      params.push(Boolean(req.body.is_healthy));
    }
    if (req.body.role !== undefined) {
      updates.push(`role = $${pIdx++}`);
      params.push(req.body.role);
    }
    if (req.body.kill_switch_enabled !== undefined) {
      updates.push(`kill_switch_enabled = $${pIdx++}`);
      params.push(Boolean(req.body.kill_switch_enabled));
    }
    if (req.body.onion_routing_enabled !== undefined) {
      const on = Boolean(req.body.onion_routing_enabled);
      updates.push(`onion_routing_enabled = $${pIdx++}`);
      params.push(on);
      updates.push(`onion_hops = $${pIdx++}`);
      params.push(on ? 3 : 0);
    } else if (req.body.onion_hops !== undefined) {
      const hops = Number(req.body.onion_hops);
      updates.push(`onion_routing_enabled = $${pIdx++}`);
      params.push(hops > 0);
      updates.push(`onion_hops = $${pIdx++}`);
      params.push(hops);
    }
    if (req.body.status) {
      if (req.body.status === 'quarantined') {
        updates.push('is_quarantined = TRUE, is_healthy = FALSE');
        // A block put on a device that is only waiting must outlive its approval.
        if (DeviceAdmission.heldOnly(existing)) {
          updates.push(`quarantine_reason = $${pIdx++}`);
          params.push(manualReason());
        }
      } else if (req.body.status === 'active') {
        updates.push('is_quarantined = FALSE, is_healthy = TRUE');
      }
    }

    if (updates.length > 0) {
      updates.push('updated_at = NOW()');
      params.push(req.params.id);
      const statement = `UPDATE nodes SET ${updates.join(', ')} WHERE id = $${pIdx}`;
      if (!renamed) {
        await pool.query(statement, params);
      } else if (!(await updateUnlessNamed(pool, existing, name, statement, params))) {
        return res.status(409).json({ error: 'another device already has this name', code: 'name_in_use' });
      }
    }
    // Lifting a quarantine by any route lets the node register again.
    if (req.body.status === 'active') {
      await RevocationEngine.liftQuarantineRevocation(req.params.id);
      if (existing.is_quarantined) {
        logAuditEvent({
          eventType: 'NODE_LIFT_QUARANTINE',
          organizationId: existing.organization_id || 'org-default',
          severity: 'info',
          actorUserId: req.user.id,
          actorUsername: req.user.username,
          targetId: existing.id,
          targetType: 'node',
          message: `Quarantine lifted for node ${existing.id}`,
          ipAddress: req.ip
        });
      }
    }

    const resUp = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const updatedNode = await formatNode(resUp.rows[0], undefined, req.user);

    // A new name is a new DNS name for the peers, which they hold until the version moves.
    if (req.body.status !== undefined || req.body.is_healthy !== undefined || renamed) {
      await bumpNetmap();
    }
    if (renamed) {
      await logAuditEvent({
        eventType: 'NODE_RENAMED',
        organizationId: existing.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: existing.id,
        targetType: 'node',
        message: `Device ${existing.name} renamed to ${name}`,
        ipAddress: req.ip,
        metadata: { before: { name: existing.name }, after: { name } }
      });
    }

    await broadcastNodeEvent('NODE_UPDATE', updatedNode, req.user);

    return res.status(200).json({ node: updatedNode });
  } catch (err) {
    next(err);
  }
});

/**
 * A node that serves profile devices (ADR 0029) carries every one of their tunnels:
 * removing it disconnects them all at once. Its devices move to another gateway and the
 * node stops being a gateway first (DELETE /api/devices/gateways/:id).
 */
/**
 * Removing a node ends and bans the app that was signed in for it (a trigger), so it takes the lifecycle
 * lock first like every other writer of nodes and app sessions: see the lock order in AppAuthService.
 */
function deleteNodeRow(id) {
  return require('../services/EnrollmentService').transaction((client) =>
    client.query('DELETE FROM nodes WHERE id = $1', [id])
  );
}

/** What a removal event says of the device; where it was cannot be read once the row is gone. */
function deletedNode({ id, name, user_id, organization_id, compartment_id }) {
  return { id, name, user_id, organization_id: organization_id || 'org-default', compartment_id };
}

/** Lifting a quarantine does not admit a held device: that takes POST /:id/approve. */
function refuseHeld(node, res) {
  if (!DeviceAdmission.heldOnly(node)) return false;
  res.status(409).json({
    code: 'awaiting_admission',
    error: 'This device is not quarantined: it waits for approval. Approve or refuse it instead.'
  });
  return true;
}

/** What is left once a quarantine is lifted: a hold underneath it stays. */
function liftedResult(node) {
  return node.admission_hold
    ? { is_quarantined: true, status: 'quarantined', admission_hold: node.admission_hold }
    : { is_quarantined: false, status: 'active' };
}

/**
 * A member cannot remove a blocked device: removing it, then adding a new one, would undo the administrator's block.
 * An administrator still can. One that only waits for approval, or whose key ran out, was not blocked by anyone.
 */
function refuseRemovalOfBlocked(node, req, res) {
  if (!node.is_quarantined || ADMISSION_WAIT_REASONS.includes(node.quarantine_reason) || isAdministrator(req.user)) {
    return false;
  }
  logAuditEvent({
    eventType: 'NODE_REMOVE_REFUSED',
    organizationId: node.organization_id || 'org-default',
    severity: 'warn',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId: node.id,
    targetType: 'node',
    message: `Removal of blocked device ${node.name} (${node.id}) refused for a non-administrator`,
    ipAddress: req.ip
  });
  res.status(409).json({
    error: 'device_blocked',
    code: 'device_blocked',
    message: 'This device was blocked by an administrator; ask them to unblock or remove it.'
  });
  return true;
}

/** A member who blocks a device that is already blocked would replace the administrator's reason with theirs. */
function refuseOverBlock(node, req, res) {
  if (!node.is_quarantined || ADMISSION_WAIT_REASONS.includes(node.quarantine_reason) || isAdministrator(req.user)) {
    return false;
  }
  res.status(409).json({ error: 'device_blocked', code: 'device_blocked', message: 'This device is already blocked.' });
  return true;
}

function refuseProfileGateway(node, res) {
  if (!node || !node.profile_gateway_endpoint) return false;
  res.status(409).json({
    code: 'profile_gateway_in_use',
    error:
      'This node is a gateway for your WireGuard profile devices. Removing it would disconnect the devices it serves. Move them to another gateway and remove this one from the gateways in Settings first.'
  });
  return true;
}

// 5. Delete / Revoke Node
router.delete('/:id', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const node = nodeRes.rows[0] || null;

    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }
    if (refuseProfileGateway(node, res)) return;

    if (refuseRemovalOfBlocked(node, req, res)) return;

    // 1. Write public key to revoked_keys table and bump the policy epoch.
    //    Every peer receives the revocation on its next heartbeat (≤20 s) and
    //    removes the key from its WireGuard peer list and compiled ACL.
    await RevocationEngine.revokeNodeKeys([req.params.id], {
      reason: 'node_revoked',
      actorId: req.user.id
    });

    // 2. Remove the node record — the key is already blacklisted.
    await deleteNodeRow(req.params.id);
    await NodeCredentialService.revokeNodeCredentials(req.params.id);

    await bumpNetmap();

    logAuditEvent({
      eventType: 'NODE_REVOKE',
      organizationId: node.organization_id || 'org-default',
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'node',
      message: `Node ${node.name} (${req.params.id}) revoked — key propagated to all peers`,
      ipAddress: req.ip
    });

    await broadcastNodeEvent('NODE_DELETE', deletedNode(node), req.user);

    return res.status(200).json({ success: true, message: 'Node revoked successfully' });
  } catch (err) {
    next(err);
  }
});

// 5b. Revoke Node Cryptographic Key (OpenAPI 3.1.0: POST /nodes/:id/revoke)
router.post('/:id/revoke', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const node = nodeRes.rows[0] || null;

    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }
    if (refuseProfileGateway(node, res)) return;
    if (refuseRemovalOfBlocked(node, req, res)) return;

    await RevocationEngine.revokeNodeKeys([req.params.id], {
      reason: revocationReason(req.body?.reason),
      actorId: req.user.id
    });

    await deleteNodeRow(req.params.id);
    await NodeCredentialService.revokeNodeCredentials(req.params.id);
    await bumpNetmap();

    logAuditEvent({
      eventType: 'NODE_REVOKE',
      organizationId: node.organization_id || 'org-default',
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: req.params.id,
      targetType: 'node',
      message: `Node ${node.name} (${req.params.id}) revoked via API - key propagated to all peers`,
      ipAddress: req.ip
    });

    await broadcastNodeEvent('NODE_DELETE', deletedNode(node), req.user);

    return res.status(200).json({ success: true, message: 'Node revoked successfully' });
  } catch (err) {
    next(err);
  }
});

/** The device a decision is about, for a caller who may take it. Answers the request itself when they may not. */
async function nodeToAdminister(req, res) {
  const found = await getPgPool().query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
  const node = found.rows[0] || null;
  const access = verifyNodeAccess(node, req.user, true);
  if (!access.ok) {
    res.status(access.error).json({ error: access.message });
    return null;
  }
  if (!canAdministerNodes(req.user)) {
    refusePrivileged(res);
    return null;
  }
  return node;
}

// 5c. Approve or refuse a device that is held (ADR 0045), and set when its key expires.
for (const decision of ['approve', 'reject']) {
  router.post(`/:id/${decision}`, async (req, res, next) => {
    try {
      const node = await nodeToAdminister(req, res);
      if (!node) return;
      const decided = await DeviceAdmission.decide(node.id, decision, req.user, req.ip);
      const view = await formatNode(decided, undefined, req.user);
      await broadcastNodeEvent('NODE_UPDATE', view, req.user);
      return res.json({ node: view });
    } catch (err) {
      if (err instanceof DeviceAdmission.AdmissionError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });
}

// Ask a device for a new key (ADR 0046). It answers at its next heartbeat; its id and address stay.
router.post('/:id/rotate-key', async (req, res, next) => {
  try {
    const node = await nodeToAdminister(req, res);
    if (!node) return;
    const asked = await KeyRotation.request(node, req.user, req.ip, {
      signAgain: req.body?.sign_again === true
    });
    return res.status(202).json({ node: await formatNode(asked, undefined, req.user) });
  } catch (err) {
    if (err instanceof KeyRotation.RotationError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

router.put('/:id/key-expiry', async (req, res, next) => {
  try {
    const node = await nodeToAdminister(req, res);
    if (!node) return;
    const updated = await DeviceAdmission.setKeyExpiry(node, req.body, req.user, req.ip);
    const view = await formatNode(updated, undefined, req.user);
    await broadcastNodeEvent('NODE_UPDATE', view, req.user);
    return res.json({ node: view });
  } catch (err) {
    if (err instanceof DeviceAdmission.AdmissionError) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    next(err);
  }
});

// Whether the device asks its home router to open its WireGuard port (ADR 0083).
router.put('/:id/router-port', async (req, res, next) => {
  try {
    const node = await nodeToAdminister(req, res);
    if (!node) return;
    const updated = await RouterPort.choose(node, req.body?.on, req.user, req.ip);
    const view = await formatNode(updated, undefined, req.user);
    await broadcastNodeEvent('NODE_UPDATE', view, req.user);
    return res.json({ node: view });
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

// 5d. Quarantine Node (OpenAPI 3.1.0: POST /nodes/:id/quarantine)
router.post('/:id/quarantine', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const node = nodeRes.rows[0] || null;

    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }

    if (refuseOverBlock(node, req, res)) return;
    const reason = manualReason(req.body?.reason || req.body?.params?.reason);

    await pool.query(
      'UPDATE nodes SET is_quarantined = TRUE, is_healthy = FALSE, quarantine_reason = $1, updated_at = NOW() WHERE id = $2',
      [reason, node.id]
    );

    await NodeCredentialService.revokeNodeCredentials(node.id);
    await RevocationEngine.revokeNodeKeys([node.id], {
      reason: `quarantine: ${reason}`,
      actorId: req.user.id
    });
    await bumpNetmap();

    logAuditEvent({
      eventType: 'NODE_QUARANTINE',
      organizationId: node.organization_id || 'org-default',
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: node.id,
      targetType: 'node',
      message: `Node ${node.id} quarantined: ${reason}`,
      ipAddress: req.ip
    });

    await broadcastNodeEvent('NODE_QUARANTINE', { id: node.id, is_quarantined: true, reason }, req.user);

    return res.status(200).json({
      success: true,
      message: 'Node quarantined successfully',
      result: { is_quarantined: true, status: 'quarantined' }
    });
  } catch (err) {
    next(err);
  }
});

// 5e. Unquarantine Node (OpenAPI 3.1.0: POST /nodes/:id/unquarantine)
router.post('/:id/unquarantine', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const node = nodeRes.rows[0] || null;

    const access = verifyNodeAccess(node, req.user, true);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }
    // A quarantined node's owner must not lift the quarantine from the node's own account.
    if (!canAdministerNodes(req.user)) return refusePrivileged(res);
    if (refuseHeld(node, res)) return;

    await pool.query(
      'UPDATE nodes SET is_quarantined = FALSE, is_healthy = TRUE, quarantine_reason = NULL, updated_at = NOW() WHERE id = $1',
      [node.id]
    );

    // The same as the lift_quarantine action: the quarantine revoked the node's key, and a
    // node whose key is revoked is refused when it registers again.
    await RevocationEngine.liftQuarantineRevocation(node.id);
    await bumpNetmap();

    logAuditEvent({
      eventType: 'NODE_LIFT_QUARANTINE',
      organizationId: node.organization_id || 'org-default',
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: node.id,
      targetType: 'node',
      message: `Quarantine lifted for node ${node.id}`,
      ipAddress: req.ip
    });

    await broadcastNodeEvent('NODE_LIFT_QUARANTINE', { id: node.id, is_quarantined: false }, req.user);

    return res.status(200).json({
      success: true,
      message: 'Node unquarantined successfully',
      result: liftedResult(node)
    });
  } catch (err) {
    next(err);
  }
});

// 6. Node Actions: ping, set_exit, quarantine, lift_quarantine, toggle_onion, set_onion
router.post('/:id/action', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const nodeRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [req.params.id]);
    const node = nodeRes.rows[0] || null;

    const { action } = req.body || {};
    if (!action) {
      return res.status(400).json({ error: 'Missing action parameter' });
    }

    // A connection test asks the gateway to send something, so it is not a read.
    const isMutating = true;
    const access = verifyNodeAccess(node, req.user, isMutating);
    if (!access.ok) {
      return res.status(access.error).json({ error: access.message });
    }

    if (action === 'ping') {
      // Kept for older consoles: it now starts a real probe (ADR 0042) and answers with its
      // request id, instead of reporting the last stored number as if it were a test.
      const outcome = await ProbeService.request(node, req.user);
      return res.status(outcome.http).json({ success: outcome.http < 300, result: outcome.body });
    }

    if ((action === 'set_exit' || action === 'lift_quarantine') && !canAdministerNodes(req.user)) {
      return refusePrivileged(res);
    }

    if (action === 'set_exit') {
      await pool.query("UPDATE nodes SET role = 'EXIT_BRIDGE', updated_at = NOW() WHERE id = $1", [node.id]);

      logAuditEvent({
        eventType: 'NODE_SET_EXIT',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} designated as EXIT_BRIDGE`,
        ipAddress: req.ip
      });

      await broadcastNodeEvent('NODE_ACTION_SET_EXIT', { id: node.id, role: 'EXIT_BRIDGE' }, req.user);

      return res.status(200).json({
        success: true,
        result: {
          is_exit_node: true,
          status: node.is_quarantined ? 'quarantined' : 'active'
        }
      });
    }

    if (action === 'toggle_onion' || action === 'set_onion') {
      const currentVal = Boolean(node.onion_routing_enabled);
      let newVal;
      if (req.body.params && req.body.params.enabled !== undefined) {
        newVal = Boolean(req.body.params.enabled);
      } else if (req.body.enabled !== undefined) {
        newVal = Boolean(req.body.enabled);
      } else if (req.body.params && req.body.params.onion_hops !== undefined) {
        newVal = Number(req.body.params.onion_hops) > 0;
      } else if (req.body.onion_hops !== undefined) {
        newVal = Number(req.body.onion_hops) > 0;
      } else {
        newVal = !currentVal;
      }

      const hops = newVal ? 3 : 0;
      if (newVal && (await refuseOnion(node.organization_id, res))) return;

      await pool.query(
        'UPDATE nodes SET onion_routing_enabled = $1, onion_hops = $2, updated_at = NOW() WHERE id = $3',
        [newVal, hops, node.id]
      );
      const resUp = await pool.query('SELECT * FROM nodes WHERE id = $1', [node.id]);
      const updatedRow = resUp.rows[0];

      logAuditEvent({
        eventType: 'NODE_ONION_TOGGLE',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} 3-hop onion obfuscation set to ${newVal}`,
        ipAddress: req.ip,
        metadata: { onion_routing_enabled: newVal, onion_hops: hops }
      });

      const formatted = await formatNode(updatedRow, undefined, req.user);
      await broadcastNodeEvent('NODE_ACTION_ONION', formatted, req.user);

      return res.status(200).json({
        success: true,
        onion_routing_enabled: newVal,
        onion_hops: hops,
        node: formatted,
        result: {
          onion_routing_enabled: newVal,
          onion_hops: hops,
          status: formatted.status
        }
      });
    }

    if (action === 'quarantine') {
      if (refuseOverBlock(node, req, res)) return;
      const reason = manualReason(req.body.reason || req.body.params?.reason);

      await pool.query(
        `
        UPDATE nodes SET
          is_quarantined = TRUE,
          is_healthy = FALSE,
          quarantine_reason = $1,
          updated_at = NOW()
        WHERE id = $2
      `,
        [reason, node.id]
      );

      // Revoke the node's credential AND write its WireGuard key to revoked_keys.
      // Every other peer receives the revocation on its next heartbeat (≤20 s)
      // and removes the quarantined node from its WireGuard peer list and ACL.
      await NodeCredentialService.revokeNodeCredentials(node.id);
      await RevocationEngine.revokeNodeKeys([node.id], {
        reason: `quarantine: ${reason}`,
        actorId: req.user.id
      });
      await bumpNetmap();

      logAuditEvent({
        eventType: 'NODE_QUARANTINE',
        organizationId: node.organization_id || 'org-default',
        severity: 'warn',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} quarantined: ${reason}`,
        ipAddress: req.ip
      });

      await broadcastNodeEvent('NODE_QUARANTINE', { id: node.id, is_quarantined: true, reason }, req.user);

      return res.status(200).json({
        success: true,
        result: {
          is_quarantined: true,
          status: 'quarantined'
        }
      });
    }

    if (action === 'lift_quarantine') {
      if (refuseHeld(node, res)) return;
      await pool.query(
        `
        UPDATE nodes SET
          is_quarantined = FALSE,
          is_healthy = TRUE,
          quarantine_reason = NULL,
          updated_at = NOW()
        WHERE id = $1
      `,
        [node.id]
      );

      // The quarantine revoked the node's key, and a revoked key cannot register. The
      // node's credential was revoked too, so without this it could never come back.
      await RevocationEngine.liftQuarantineRevocation(node.id);
      await bumpNetmap();

      logAuditEvent({
        eventType: 'NODE_LIFT_QUARANTINE',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Quarantine lifted for node ${node.id}`,
        ipAddress: req.ip
      });

      await broadcastNodeEvent('NODE_LIFT_QUARANTINE', { id: node.id, is_quarantined: false }, req.user);

      return res.status(200).json({
        success: true,
        result: liftedResult(node)
      });
    }

    if (action === 'set_transport') {
      // Transports a node can run. OpenVPN and VLESS used to be accepted and stored,
      // and no node ever used them.
      const allowedTransports = ['wireguard', 'amneziawg'];
      const transport = req.body.transport || req.body.params?.transport;
      if (!transport || !allowedTransports.includes(transport)) {
        return res.status(400).json({ error: `Invalid transport. Allowed: ${allowedTransports.join(', ')}` });
      }

      const stealth_config = req.body.stealth_config || req.body.params?.stealth_config || null;

      await pool.query(`UPDATE nodes SET transport = $1, stealth_config = $2, updated_at = NOW() WHERE id = $3`, [
        transport,
        stealth_config ? JSON.stringify(stealth_config) : null,
        node.id
      ]);

      await bumpNetmap();

      logAuditEvent({
        eventType: 'NODE_SET_TRANSPORT',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} transport set to ${transport}`,
        ipAddress: req.ip,
        metadata: { transport, stealth_config }
      });

      const updatedRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [node.id]);
      const formatted = await formatNode(updatedRes.rows[0], undefined, req.user);

      await broadcastNodeEvent('NODE_ACTION_TRANSPORT', formatted, req.user);

      return res.status(200).json({
        success: true,
        transport,
        stealth_config,
        node: formatted
      });
    }

    if (action === 'set_daita') {
      const allowedModes = ['off', 'balanced', 'paranoid'];
      const mode = req.body.daita_mode || req.body.mode || req.body.params?.daita_mode || req.body.params?.mode;
      if (!mode || !allowedModes.includes(mode)) {
        return res.status(400).json({ error: `Invalid daita_mode. Allowed: ${allowedModes.join(', ')}` });
      }

      await pool.query(`UPDATE nodes SET daita_mode = $1, updated_at = NOW() WHERE id = $2`, [mode, node.id]);

      await bumpNetmap();

      logAuditEvent({
        eventType: 'NODE_SET_DAITA',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} DAITA mode set to ${mode}`,
        ipAddress: req.ip,
        metadata: { daita_mode: mode }
      });

      const updatedRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [node.id]);
      const formatted = await formatNode(updatedRes.rows[0], undefined, req.user);

      await broadcastNodeEvent('NODE_ACTION_DAITA', formatted, req.user);

      return res.status(200).json({
        success: true,
        daita_mode: mode,
        node: formatted
      });
    }

    if (action === 'set_dns_name') {
      const dnsName = req.body.dns_name || req.body.params?.dns_name;
      if (!dnsName || typeof dnsName !== 'string') {
        return res.status(400).json({ error: 'dns_name string is required' });
      }

      // The ending is the organisation's: only the first part is anybody's to choose.
      const wanted = slugLabel(dnsName.split('.')[0]);
      if (!wanted)
        return res.status(400).json({ error: 'the name needs a letter or a digit', code: 'invalid_dns_name' });
      const { rows: orgs } = await pool.query('SELECT search_domain, slug FROM organizations WHERE id = $1', [
        node.organization_id || 'org-default'
      ]);
      const stored = `${wanted}.${effectiveSearchDomain(orgs[0]?.search_domain, orgs[0]?.slug)}`;
      const free = await updateUnlessNamed(
        pool,
        node,
        wanted,
        'UPDATE nodes SET dns_name = $1, updated_at = NOW() WHERE id = $2',
        [stored, node.id]
      );
      if (!free) return res.status(409).json({ error: 'dns_name is already in use', code: 'dns_name_in_use' });

      await bumpNetmap();

      logAuditEvent({
        eventType: 'NODE_SET_DNS_NAME',
        organizationId: node.organization_id || 'org-default',
        severity: 'info',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: node.id,
        targetType: 'node',
        message: `Node ${node.id} DNS name set to ${stored}`,
        ipAddress: req.ip,
        metadata: { dns_name: stored }
      });

      const updatedRes = await pool.query('SELECT * FROM nodes WHERE id = $1', [node.id]);
      const formatted = await formatNode(updatedRes.rows[0], undefined, req.user);

      await broadcastNodeEvent('NODE_ACTION_DNS_NAME', formatted, req.user);

      return res.status(200).json({
        success: true,
        dns_name: stored,
        node: formatted
      });
    }

    return res.status(400).json({ error: `Unsupported action '${action}'` });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
