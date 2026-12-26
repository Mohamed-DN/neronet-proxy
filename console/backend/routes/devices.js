/**
 * Profile devices (ADR 0029, phase A).
 *
 * A device that runs a standard WireGuard app joins through its organisation's gateway
 * with a static profile. The caller -- the browser, or one of our apps -- generates the
 * key pair; this API receives the public key and the PSK the gateway must know, and
 * answers with everything else the profile needs. It never sees or returns a private key.
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireAdministrator, administers } = require('../middleware/rbac');
const { ownPasswordLimiter } = require('../middleware/rateLimit');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { NOT_A_JUDGEMENT, isAdministrator } = require('../utils/quarantine');
const { allocateNextVip, normalisePublicKeyHex, publicKeyForms } = require('../utils/crypto');
const { parseDeviceName, firstFreeName } = require('../utils/deviceName');
const EnrollmentService = require('../services/EnrollmentService');
const AclEngine = require('../services/AclEngine');
const ExitService = require('../services/ExitService');
const { MESH_DNS, meshDnsEnabled, effectiveSearchDomain, covers } = require('../utils/meshNames');
const ProfileGatewayService = require('../services/ProfileGatewayService');
const { assign, markDefault, validEndpoint, withNetmapTransaction } = ProfileGatewayService;
const DeviceNameService = require('../services/DeviceNameService');
const DevicePersonService = require('../services/DevicePersonService');
const OwnDevices = require('../services/OwnDevices');
const AccessMethodService = require('../services/AccessMethodService');
const ConnectionOrderService = require('../services/ConnectionOrderService');

router.use(authenticateToken);
router.use(resolveUserOrg);

const orgOf = (req) => req.user.organization_id || 'org-default';
const OVERLAY = ['100.64.0.0/10'];

function isKey(value) {
  if (typeof value !== 'string') return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

// A node enrolled over the control plane stores its key in hex; a WireGuard
// configuration takes base64. The profile is built from this answer, so it carries the
// form every WireGuard app reads.
function wireguardKey(stored) {
  const hex = normalisePublicKeyHex(stored);
  return hex ? Buffer.from(hex, 'hex').toString('base64') : null;
}

// The strict-network tunnel (docker-compose.wss.yml, ADR 0032 draft method wg-wss). Its
// path prefix is a per-installation secret: anyone who knows it can open the WebSocket,
// though only to the gateway's WireGuard port, where the device key still decides. It is
// given to a signed-in user together with the profile they just made, never in a
// public answer. A malformed or missing value turns the whole field off.
const WSS_PATH_PREFIX = /^[A-Za-z0-9_-]{16,128}$/;
const WSS_URL = /^wss:\/\/[A-Za-z0-9.[\]:-]{1,255}$/;
const HOST_HEADER = /^[A-Za-z0-9.[\]:-]{1,255}$/;

function strictNetworkOf(req) {
  const pathPrefix = process.env.NERONET_WSS_PATH_PREFIX || '';
  if (!WSS_PATH_PREFIX.test(pathPrefix)) return null;
  const remote = process.env.NERONET_WSS_UPSTREAM || 'gateway:51820';
  if (!validEndpoint(remote)) return null;
  let url = (process.env.NERONET_WSS_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!url) {
    const host = req.get('host');
    if (!host || !HOST_HEADER.test(host)) return null;
    url = `wss://${host}`;
  }
  if (!WSS_URL.test(url)) return null;
  return {
    url,
    path_prefix: pathPrefix,
    remote,
    // What the alternative profile says instead of the gateway's address: the local end
    // of the client, a smaller MTU for the WebSocket and TLS overhead, and a keepalive
    // under the idle timeouts of common reverse proxies (60 s in nginx).
    local_endpoint: '127.0.0.1:51820',
    mtu: 1380,
    persistent_keepalive: 20
  };
}

// The answer a gateway gets in every response: what a profile needs and what the
// Settings table shows. Never a private key; the public key is what profiles carry.
function gatewayView(row) {
  return {
    node_id: row.id,
    name: row.name || row.id,
    public_key: wireguardKey(row.public_key),
    endpoint: row.profile_gateway_endpoint,
    is_default: Boolean(row.is_default_profile_gateway)
  };
}

// The gateways that serve this organisation's profile devices, the default first, with
// how many devices each serves and when it was last heard from.
router.get('/gateways', async (req, res, next) => {
  try {
    const org = orgOf(req);
    const [rows, served] = await Promise.all([
      ProfileGatewayService.gateways(org),
      ProfileGatewayService.devicesServed(org)
    ]);
    const gateways = rows.map((row, i) => ({
      // The first row is the default, flagged or not (ProfileGatewayService's order).
      ...gatewayView({ ...row, is_default_profile_gateway: i === 0 }),
      devices: served.get(row.id) || 0,
      overlay_ipv4: row.overlay_ipv4 || null,
      online: Boolean(row.is_healthy) && !row.is_quarantined,
      last_seen_at: row.last_heartbeat ? new Date(row.last_heartbeat).toISOString() : null
    }));
    return res.json({ gateways });
  } catch (err) {
    next(err);
  }
});

const hostOf = (endpoint) => endpoint.slice(0, endpoint.lastIndexOf(':')).toLowerCase();

// Make a node of the caller's organisation a gateway for profile devices, or change its
// endpoint. Other gateways stay. It becomes the default when `default` is true or when the
// organisation has no default yet; the default is handed away only by making another
// gateway the default.
router.put('/gateway', requireAdministrator, async (req, res, next) => {
  try {
    const { node_id, endpoint } = req.body || {};
    const wantDefault = req.body ? req.body.default : undefined;
    if (!validEndpoint(endpoint)) return res.status(400).json({ error: 'endpoint must be host:port' });
    if (wantDefault !== undefined && typeof wantDefault !== 'boolean') {
      return res.status(400).json({ error: 'default must be a boolean' });
    }
    const org = orgOf(req);
    const { rows: names } = await getPgPool().query(
      `SELECT search_domain, slug, CASE WHEN old_search_domain_until > NOW() THEN old_search_domain END AS old
         FROM organizations WHERE id = $1`,
      [org]
    );
    // Devices look for the gateway outside, so its name cannot be one that the mesh answers, also under the ending before.
    const endings = names.flatMap((o) => [effectiveSearchDomain(o.search_domain, o.slug), o.old]).filter(Boolean);
    if (endings.some((ending) => covers(ending, hostOf(endpoint)))) {
      return res.status(400).json({ error: 'this name is one of the network itself', code: 'ending_covers_server' });
    }
    const node = (
      await getPgPool().query(
        `SELECT id, name, public_key, profile_gateway_endpoint FROM nodes WHERE id = $1 AND COALESCE(organization_id, 'org-default') = $2
            AND device_kind = 'mesh'`,
        [node_id, org]
      )
    ).rows[0];
    if (!node) return res.status(404).json({ error: `no node ${node_id}` });

    // The address stands in what each device was given: it goes on looking for the old one (ADR 0029).
    const moved = node.profile_gateway_endpoint && node.profile_gateway_endpoint !== endpoint;
    const left = moved ? (await ProfileGatewayService.devicesServed(org)).get(node.id) || 0 : 0;
    const isDefault = await assign(org, node.id, endpoint, wantDefault === true);

    await logAuditEvent({
      eventType: 'PROFILE_GATEWAY_SET',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: node.id,
      targetType: 'node',
      message: `Node ${node.id} serves profile devices at ${endpoint}${isDefault ? ' (default)' : ''}${
        left > 0 ? `; ${left} device(s) still have the address before` : ''
      }`,
      ipAddress: req.ip,
      metadata: { after: { node_id: node.id, endpoint, is_default: isDefault } }
    });
    return res.status(200).json({
      gateway: gatewayView({ ...node, profile_gateway_endpoint: endpoint, is_default_profile_gateway: isDefault }),
      ...(left > 0 && { devices_with_old_address: left })
    });
  } catch (err) {
    next(err);
  }
});

// The gateway new devices join unless an administrator chooses another.
router.put('/gateways/:id/default', requireAdministrator, async (req, res, next) => {
  try {
    const org = orgOf(req);
    const gateway = await ProfileGatewayService.gatewayById(org, req.params.id);
    if (!gateway) return res.status(404).json({ error: 'no_such_gateway', code: 'no_such_gateway' });
    await withNetmapTransaction((client) => markDefault(client, org, gateway.id));
    await logAuditEvent({
      eventType: 'PROFILE_GATEWAY_DEFAULT_SET',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: gateway.id,
      targetType: 'node',
      message: `New profile devices join through gateway ${gateway.id}`,
      ipAddress: req.ip,
      metadata: { after: { default_gateway: gateway.id } }
    });
    return res.json({ gateway: gatewayView({ ...gateway, is_default_profile_gateway: true }) });
  } catch (err) {
    next(err);
  }
});

// Stop a node serving profile devices. Refused while it still serves any (each would lose
// its tunnel), and for the default while another gateway exists (new devices need one).
router.delete('/gateways/:id', requireAdministrator, async (req, res, next) => {
  try {
    const org = orgOf(req);
    const all = await ProfileGatewayService.gateways(org);
    const gateway = all.find((g) => g.id === req.params.id);
    if (!gateway) return res.status(404).json({ error: 'no_such_gateway', code: 'no_such_gateway' });
    const devices = (await ProfileGatewayService.devicesServed(org)).get(gateway.id) || 0;
    if (devices > 0) {
      return res.status(409).json({
        code: 'profile_gateway_serves_devices',
        devices,
        error: `This gateway still serves ${devices} device(s). Move them to another gateway first.`
      });
    }
    if (all[0].id === gateway.id && all.length > 1) {
      return res.status(409).json({
        code: 'profile_gateway_is_default',
        error: 'New devices join through this gateway. Make another gateway the default first.'
      });
    }
    await withNetmapTransaction((client) =>
      client.query(
        'UPDATE nodes SET profile_gateway_endpoint = NULL, is_default_profile_gateway = FALSE WHERE id = $1',
        [gateway.id]
      )
    );
    await logAuditEvent({
      eventType: 'PROFILE_GATEWAY_REMOVED',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: gateway.id,
      targetType: 'node',
      message: `Node ${gateway.id} no longer serves profile devices`,
      ipAddress: req.ip,
      metadata: { before: { node_id: gateway.id, endpoint: gateway.profile_gateway_endpoint } }
    });
    return res.json({ removed: gateway.id });
  } catch (err) {
    next(err);
  }
});

// Move a profile device to another gateway of its organisation. A stock WireGuard profile
// names one gateway (one [Peer], one Endpoint), so the person must import a new profile:
// the answer says so and carries what the new [Peer] section needs.
router.put('/:id/gateway', async (req, res, next) => {
  try {
    const org = orgOf(req);
    const { gateway_node_id } = req.body || {};
    if (typeof gateway_node_id !== 'string' || !gateway_node_id) {
      return res.status(400).json({ error: 'gateway_node_id must be a node id' });
    }
    const device = (
      await getPgPool().query(
        `SELECT id, gateway_node_id FROM nodes
          WHERE id = $1 AND device_kind = 'profile' AND COALESCE(organization_id, 'org-default') = $2`,
        [req.params.id, org]
      )
    ).rows[0];
    if (!device) return res.status(404).json({ error: `no device ${req.params.id}` });
    if (!(await ProfileGatewayService.mayUseGateway(req.user, org, gateway_node_id))) {
      return res.status(403).json({ error: 'gateway_not_permitted', code: 'gateway_not_permitted' });
    }
    const gateway = await ProfileGatewayService.gatewayById(org, gateway_node_id);
    if (!gateway) return res.status(404).json({ error: 'no_such_gateway', code: 'no_such_gateway' });
    const before = await ProfileGatewayService.servingGateway(org, device.gateway_node_id);
    const changed = !before || before.id !== gateway.id;

    await withNetmapTransaction((client) =>
      client.query('UPDATE nodes SET gateway_node_id = $1 WHERE id = $2', [gateway.id, device.id])
    );
    await logAuditEvent({
      eventType: 'DEVICE_GATEWAY_SET',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: device.id,
      targetType: 'node',
      message: changed
        ? `Device ${device.id} moved from gateway ${before ? before.id : 'none'} to ${gateway.id}; its profile must be imported again`
        : `Device ${device.id} stays on gateway ${gateway.id}`,
      ipAddress: req.ip,
      metadata: { before: { gateway_node_id: before ? before.id : null }, after: { gateway_node_id: gateway.id } }
    });
    const view = gatewayView(gateway);
    return res.json({
      device_id: device.id,
      gateway: { node_id: view.node_id, name: view.name, public_key: view.public_key, endpoint: view.endpoint },
      reimport_required: changed
    });
  } catch (err) {
    next(err);
  }
});

// ADR 0032: the exits this organisation's devices may use, and whether the caller may
// choose one. The /me page shows the full-tunnel option from this answer.
router.get('/exits', async (req, res, next) => {
  try {
    const org = orgOf(req);
    const [exits, selfService] = await Promise.all([ExitService.exitCandidates(org), ExitService.selfService(org)]);
    const canChoose = administers(req.user) || selfService;
    return res.json({ can_choose: canChoose, self_service: selfService, exits });
  } catch (err) {
    next(err);
  }
});

// Whether a device's owner may choose its exit, or only an administrator.
router.put('/exit-policy', requireAdministrator, async (req, res, next) => {
  try {
    const { self_service } = req.body || {};
    if (typeof self_service !== 'boolean') return res.status(400).json({ error: 'self_service must be a boolean' });
    const org = orgOf(req);
    await getPgPool().query('UPDATE organizations SET exit_self_service = $1 WHERE id = $2', [self_service, org]);
    await logAuditEvent({
      eventType: 'EXIT_POLICY_SET',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: org,
      targetType: 'organization',
      message: self_service
        ? 'Device owners may now choose an exit for their devices'
        : 'Only administrators may choose an exit for a device',
      ipAddress: req.ip,
      metadata: { after: { exit_self_service: self_service } }
    });
    return res.json({ self_service });
  } catch (err) {
    next(err);
  }
});

// The exit node a request names, if it is one this organisation's devices may use.
async function validExit(org, exitNodeId) {
  if (typeof exitNodeId !== 'string' || !exitNodeId) return null;
  return (await ExitService.exitCandidates(org)).find((e) => e.node_id === exitNodeId) || null;
}

// Choose, change or remove a device's exit. Null removes it.
router.put('/:id/exit', async (req, res, next) => {
  try {
    const org = orgOf(req);
    const { exit_node_id, allow_lan } = req.body || {};
    if (exit_node_id !== null && typeof exit_node_id !== 'string') {
      return res.status(400).json({ error: 'exit_node_id must be a node id or null' });
    }
    if (allow_lan !== undefined && typeof allow_lan !== 'boolean') {
      return res.status(400).json({ error: 'allow_lan must be a boolean' });
    }
    const pool = getPgPool();
    const device = (
      await pool.query(
        `SELECT id, user_id, person_user_id, exit_allow_lan FROM nodes
          WHERE id = $1 AND device_kind = 'profile' AND COALESCE(organization_id, 'org-default') = $2`,
        [req.params.id, org]
      )
    ).rows[0];
    if (!device) return res.status(404).json({ error: `no device ${req.params.id}` });
    const theirs = administers(req.user) || !DevicePersonService.givenToAnother(device, req.user);
    if (!theirs || !(await ExitService.mayChooseExit(req.user, org, { ownerId: device.user_id }))) {
      return res.status(403).json({ error: 'exit_not_permitted', code: 'exit_not_permitted' });
    }
    // Reaching the exit's private networks is an administrator's decision only.
    if (allow_lan === true && !administers(req.user)) {
      return res.status(403).json({ error: 'exit_lan_admin_only', code: 'exit_lan_admin_only' });
    }
    let exit = null;
    if (exit_node_id !== null) {
      exit = await validExit(org, exit_node_id);
      if (!exit) return res.status(404).json({ error: 'no_such_exit', code: 'no_such_exit' });
    }
    const allowLan = exit === null ? false : allow_lan === undefined ? device.exit_allow_lan : allow_lan;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE nodes SET exit_node_id = $1, exit_allow_lan = $2 WHERE id = $3', [
        exit ? exit.node_id : null,
        allowLan,
        device.id
      ]);
      await AclEngine.bumpNetmap(client);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    await logAuditEvent({
      eventType: 'DEVICE_EXIT_SET',
      organizationId: org,
      severity: 'warn',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: device.id,
      targetType: 'node',
      message: exit
        ? `Device ${device.id} sends all its traffic through ${exit.kind} ${exit.node_id}${allowLan ? ', with access to its LAN' : ''}`
        : `Device ${device.id} no longer uses an exit`,
      ipAddress: req.ip,
      metadata: { after: { exit_node_id: exit ? exit.node_id : null, exit_allow_lan: allowLan } }
    });
    return res.json({ device_id: device.id, exit, allow_lan: allowLan });
  } catch (err) {
    next(err);
  }
});

// The ways the caller can connect a new device: allowed by the organisation and advertised by
// the gateway that would serve it (the default one, or the administrator's choice). Labels
// are plain English; the console translates them by id.
router.get('/profile/methods', async (req, res, next) => {
  try {
    const wanted = req.query.gateway_node_id;
    let gateway;
    if (typeof wanted === 'string' && wanted) {
      if (!(await ProfileGatewayService.mayUseGateway(req.user, orgOf(req), wanted))) {
        return res.status(403).json({ error: 'gateway_not_permitted', code: 'gateway_not_permitted' });
      }
      gateway = await ProfileGatewayService.gatewayById(orgOf(req), wanted);
      if (!gateway) return res.status(404).json({ error: 'no_such_gateway', code: 'no_such_gateway' });
    } else {
      gateway = await ProfileGatewayService.defaultGateway(orgOf(req));
    }
    const usable = await AccessMethodService.availableMethods(orgOf(req), gateway, strictNetworkOf(req) !== null);
    // ADR 0037: the person's connection order says which method comes first and which are offered
    // as alternatives; a method the order leaves out is not offered.
    const { order, origin } = await ConnectionOrderService.orderForNewDevice(orgOf(req), req.user.id, usable);
    res.set('Cache-Control', 'no-store');
    return res.json({
      default: order[0] || 'wireguard',
      order_origin: origin,
      methods: order.map((id) => ({ id, label: AccessMethodService.LABELS[id] }))
    });
  } catch (err) {
    next(err);
  }
});

// Which of the caller's own devices reach the others (ADR 0088), and their word on one of them.
const own = (handler) => async (req, res, next) => {
  try {
    await handler(req);
    return res.json({ own_devices: await OwnDevices.mine(orgOf(req), req.user.id) });
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};
router.get(
  '/own',
  own(() => {})
);
router.put(
  '/:id/own',
  ownPasswordLimiter,
  own((req) =>
    OwnDevices.letIn(orgOf(req), req.params.id, req.user, {
      proof: { code: req.body?.totp_code, recovery_code: req.body?.recovery_code },
      ipAddress: req.ip
    })
  )
);
router.delete(
  '/:id/own',
  own((req) => OwnDevices.takeOut(orgOf(req), req.params.id, req.user, req.ip))
);

// "Only I use it": the person who added a device with a store app says that it is theirs, so that what is opened to them
// by name opens on it too. Anybody may say it of a device they added, and of nobody but themselves. What an administrator
// said stays, "nobody" included (routes/nodes.js, PUT /:id/person).
router.put('/:id/only-me', async (req, res, next) => {
  try {
    const { only_me: onlyMe } = req.body || {};
    if (typeof onlyMe !== 'boolean') return res.status(400).json({ error: 'only_me must be a boolean' });
    const org = orgOf(req);
    const { rows } = await getPgPool().query(
      `SELECT id FROM nodes
        WHERE id = $1 AND user_id = $2 AND device_kind = 'profile' AND COALESCE(organization_id, 'org-default') = $3`,
      [req.params.id, req.user.id, org]
    );
    if (rows.length === 0) return res.status(404).json({ error: `no device ${req.params.id}` });
    const [device] = rows;
    const changed = await DevicePersonService.declare(device.id, org, req.user.id, onlyMe);
    if (changed === null) {
      return res.status(409).json({
        error: 'person_named_by_admin',
        code: 'person_named_by_admin',
        message: 'An administrator said whose device this is.'
      });
    }
    if (changed) {
      await logAuditEvent({
        eventType: 'NODE_PERSON_SET',
        organizationId: org,
        severity: 'warn',
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        targetId: device.id,
        targetType: 'node',
        message: onlyMe
          ? `${req.user.username} said that only they use ${device.id}`
          : `${req.user.username} said that others use ${device.id} too`,
        ipAddress: req.ip,
        metadata: { previous: onlyMe ? null : req.user.id, current: onlyMe ? req.user.id : null, source: 'declared' }
      });
    }
    return res.json({ device_id: device.id, only_me: onlyMe });
  } catch (err) {
    next(err);
  }
});

// Register a profile device from its public key.
router.post('/profile', async (req, res, next) => {
  try {
    const { name, public_key, preshared_key, exit_node_id, gateway_node_id, access_method, only_me, replaces } =
      req.body || {};
    let label = parseDeviceName(name, { symbolsOnly: true });
    if (!label) return res.status(400).json({ error: 'name must be 1 to 64 visible characters', code: 'invalid_name' });
    if (!isKey(public_key)) return res.status(400).json({ error: 'public_key must be a 32-byte base64 key' });
    if (!isKey(preshared_key)) return res.status(400).json({ error: 'preshared_key must be a 32-byte base64 key' });
    if (only_me !== undefined && typeof only_me !== 'boolean') {
      return res.status(400).json({ error: 'only_me must be a boolean' });
    }

    // A member whose device an administrator blocked cannot add another: it would undo the
    // block. A block the risk engine set by itself does not count (the score can recover).
    if (!isAdministrator(req.user)) {
      const blocked = await getPgPool().query(
        `SELECT 1 FROM nodes WHERE user_id = $1 AND COALESCE(organization_id, 'org-default') = $2
            AND is_quarantined AND NOT (COALESCE(quarantine_reason, '') = ANY($3::text[])) LIMIT 1`,
        [req.user.id, orgOf(req), NOT_A_JUDGEMENT]
      );
      if (blocked.rows.length > 0) {
        return res.status(409).json({
          error: 'owner_has_blocked_device',
          code: 'owner_has_blocked_device',
          message: 'You have a blocked device; an administrator must unblock it before you add another.'
        });
      }
    }

    // The default gateway, unless an administrator chose another of the organisation's, or the access is made again for
    // a device of the caller's own, which then stays on its gateway.
    let gateway;
    const old =
      typeof replaces === 'string' &&
      (
        await getPgPool().query(
          `SELECT gateway_node_id, exit_node_id FROM nodes WHERE id = $1 AND user_id = $2 AND device_kind = 'profile'
              AND COALESCE(person_user_id, user_id) = user_id
              AND COALESCE(organization_id, 'org-default') = $3`,
          [replaces, req.user.id, orgOf(req)]
        )
      ).rows[0];
    if (gateway_node_id !== undefined && gateway_node_id !== null) {
      if (!(await ProfileGatewayService.mayUseGateway(req.user, orgOf(req), gateway_node_id))) {
        return res.status(403).json({
          error: 'gateway_not_permitted',
          code: 'gateway_not_permitted',
          message: 'Only an administrator can choose the gateway of a device.'
        });
      }
      gateway = await ProfileGatewayService.gatewayById(orgOf(req), gateway_node_id);
      if (!gateway) return res.status(404).json({ error: 'no_such_gateway', code: 'no_such_gateway' });
    } else {
      gateway =
        (old && old.gateway_node_id && (await ProfileGatewayService.gatewayById(orgOf(req), old.gateway_node_id))) ||
        (await ProfileGatewayService.defaultGateway(orgOf(req)));
    }
    if (!gateway) {
      return res.status(409).json({
        error: 'no_profile_gateway',
        code: 'no_profile_gateway',
        message: 'This organisation has no gateway for profile devices yet; an administrator must name one.'
      });
    }

    // ADR 0036: the method must be allowed by the organisation and advertised by this
    // device's gateway. Absent means the first method of the person's connection order
    // (ADR 0037), which is plain WireGuard unless an order says otherwise.
    const usable = await AccessMethodService.availableMethods(orgOf(req), gateway, strictNetworkOf(req) !== null);
    const { order } = await ConnectionOrderService.orderForNewDevice(orgOf(req), req.user.id, usable);
    const method = access_method === undefined || access_method === null ? order[0] || 'wireguard' : access_method;
    if (typeof method !== 'string' || !AccessMethodService.METHODS.includes(method)) {
      return res.status(400).json({ error: 'invalid_access_method', code: 'invalid_access_method' });
    }
    let awgParams = null;
    if (method !== 'wireguard' && !usable.includes(method)) {
      return res.status(409).json({
        error: 'method_not_available',
        code: 'method_not_available',
        message: 'This way of connecting is not available for this device.'
      });
    }
    if (method === 'amneziawg') {
      awgParams = await AccessMethodService.paramsForProfile(orgOf(req));
      if (!awgParams) return res.status(409).json({ error: 'method_not_available', code: 'method_not_available' });
    }
    // vless-reality: the organisation's REALITY parameters (public side only) and a uuid of this
    // device's own, made here so the link and the gateway's configuration agree on it.
    let vlessParams = null;
    let vlessUuid = null;
    if (method === 'vless-reality') {
      vlessParams = await AccessMethodService.vlessParamsForProfile(orgOf(req));
      if (!vlessParams) return res.status(409).json({ error: 'method_not_available', code: 'method_not_available' });
      vlessUuid = crypto.randomUUID();
    }
    // A method the person's connection order leaves out is not offered, so it is not made either.
    if (!order.includes(method) && access_method !== undefined && access_method !== null) {
      return res.status(409).json({
        error: 'method_not_in_order',
        code: 'method_not_in_order',
        message: 'This way of connecting is switched off by the connection order.'
      });
    }

    // A full-tunnel profile (ADR 0032): every packet goes to the gateway and leaves through
    // the chosen exit. Without the right to choose one the request is refused rather than
    // answered with a profile whose internet traffic would all be dropped.
    let exit = null;
    if (exit_node_id !== undefined && exit_node_id !== null) {
      if (!(await ExitService.mayChooseExit(req.user, orgOf(req)))) {
        return res.status(403).json({
          error: 'exit_not_permitted',
          code: 'exit_not_permitted',
          message: 'Only an administrator can send a device through an exit in this organisation.'
        });
      }
      exit = await validExit(orgOf(req), exit_node_id);
      if (!exit) return res.status(404).json({ error: 'no_such_exit', code: 'no_such_exit' });
    } else if (exit_node_id === undefined && old && old.exit_node_id) {
      // Made again without a word about the exit: the caller may not choose one, and somebody chose this for them.
      // Losing it in silence would send their traffic out in the open.
      exit = await validExit(orgOf(req), old.exit_node_id);
      if (!exit) return res.status(404).json({ error: 'no_such_exit', code: 'no_such_exit' });
    }

    const taken = await getPgPool().query('SELECT 1 FROM nodes WHERE public_key = ANY($1::text[])', [
      publicKeyForms(public_key)
    ]);
    if (taken.rows.length > 0)
      return res.status(409).json({ error: 'public_key is already in use', code: 'public_key_in_use' });

    const id = `dev-${crypto.randomBytes(6).toString('hex')}`;
    let organizationId;
    let vips;
    let searchDomain;
    let storedDnsName;
    await EnrollmentService.transaction(async (client) => {
      const actor = await EnrollmentService.authorizeConsole(
        client,
        req.user,
        req.sessionAuthority.organizationIdAtIssue
      );
      organizationId = actor.organization_id;
      const org = await client.query('SELECT search_domain, slug FROM organizations WHERE id = $1', [organizationId]);
      searchDomain = effectiveSearchDomain(org.rows[0] && org.rows[0].search_domain, org.rows[0] && org.rows[0].slug);
      label = await firstFreeName(client, { organizationId, name: label, exceptId: id });
      vips = await allocateNextVip(client);
      // The name other devices reach this one by (ADR 0034), unique in the organisation.
      storedDnsName = await DeviceNameService.insertWithDnsName(
        client,
        { organizationId, name: label, searchDomain },
        (dnsName) =>
          client.query(
            `INSERT INTO nodes (id, user_id, name, public_key, preshared_key, overlay_ipv4, overlay_ipv6, role,
                              ip_class, is_healthy, is_quarantined, organization_id, device_kind, exit_node_id,
                              gateway_node_id, dns_name, access_method, vless_uuid, person_user_id,
                              person_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'CLIENT_ORIGIN', 'UNKNOWN', TRUE, FALSE, $8, 'profile', $9, $10, $11, $12, $13, $14, $15)`,
            [
              id,
              actor.id,
              label,
              public_key,
              preshared_key,
              vips.overlayIpv4,
              vips.overlayIpv6,
              organizationId,
              exit ? exit.node_id : null,
              gateway.id,
              dnsName,
              method,
              vlessUuid,
              // Whoever prepares a profile is not its person (migration 065) unless they say that nobody else uses it.
              only_me === true ? actor.id : null,
              only_me === true ? 'declared' : null
            ]
          )
      );
      await AclEngine.bumpNetmap(client);
    });

    await logAuditEvent({
      eventType: 'PROFILE_DEVICE_CREATED',
      organizationId,
      severity: 'info',
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetId: id,
      targetType: 'node',
      message: `Profile device ${id} (${label}) joined through gateway ${gateway.id} at ${vips.overlayIpv4}`,
      ipAddress: req.ip,
      metadata: {
        after: {
          id,
          name: label,
          overlay_ipv4: vips.overlayIpv4,
          gateway: gateway.id,
          access_method: method,
          exit_node_id: exit ? exit.node_id : null,
          person_user_id: only_me === true ? req.user.id : null
        }
      }
    });

    res.set('Cache-Control', 'no-store');
    return res.status(201).json({
      device_id: id,
      name: label,
      overlay_ipv4: vips.overlayIpv4,
      overlay_ipv6: vips.overlayIpv6,
      gateway: { public_key: wireguardKey(gateway.public_key), endpoint: gateway.profile_gateway_endpoint },
      allowed_ips: exit ? ExitService.FULL_TUNNEL : OVERLAY,
      // The gateway's resolver answers this address: mesh names from the netmap, and for a
      // device with an exit the rest through the exit, so no query goes around the tunnel.
      // With the mesh resolver switched off only an exit profile has anything to ask.
      dns: exit || meshDnsEnabled() ? [MESH_DNS] : [],
      // Written after the address in the DNS line, so a stock app searches it: `phone` works.
      search_domain: searchDomain,
      ...(exit ? { exit: { node_id: exit.node_id, name: exit.name, kind: exit.kind } } : {}),
      console_url: `https://${req.get('host')}/me`,
      dns_name: storedDnsName,
      strict_network: strictNetworkOf(req),
      access_method: method,
      only_me: only_me === true,
      // The organisation's obfuscation parameters, to the person who just made this device
      // and only for an AmneziaWG one. The answer is never cached.
      ...(method === 'amneziawg'
        ? { amneziawg: { endpoint: AccessMethodService.awgEndpointOf(gateway), params: awgParams } }
        : {}),
      // The device's own link, for the person who just made it. Never cached; it holds the uuid.
      ...(method === 'vless-reality'
        ? { vless: AccessMethodService.vlessProfile({ uuid: vlessUuid, params: vlessParams, gateway, name: label }) }
        : {})
    });
  } catch (err) {
    if (err && err.code === '23505') {
      // Only the key is the person's to change; any other unique clash (an overlay address
      // taken in a race) is ours, so say so instead of blaming their key.
      if (String(err.constraint || '').includes('public_key')) {
        return res.status(409).json({ error: 'public_key is already in use', code: 'public_key_in_use' });
      }
      return res
        .status(503)
        .json({ error: 'try_again', code: 'try_again', message: 'The device could not be added; try again.' });
    }
    next(err);
  }
});

module.exports = router;
