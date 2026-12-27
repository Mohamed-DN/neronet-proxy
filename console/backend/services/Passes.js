/**
 * A pass (ADR 0090): a device with a WireGuard profile for a visitor, which reaches a few services until a time and
 * nothing else. It is a device like others, with a grant for each service that ends at the same instant, and two rules
 * that keep it from everything else. AclEngine.listRules adds them, so every reader of rules says the same.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { endOf } = require('../utils/ends');
const EnrollmentService = require('./EnrollmentService');
const ProfileDevices = require('./ProfileDevices');
const ProfileGatewayService = require('./ProfileGatewayService');

/** Behind what a service lets in (-2), and before every rule that somebody wrote (0 or more). */
const ORDER = -1;
const MAX_PASSES = 20;
const MAX_SERVICES = 20;
const MIN_MINUTES = 15;
const MAX_MINUTES = 30 * 24 * 60;
/** What the gateway says that ends a pass by its own clock. */
const CAPABILITY = 'pass-end-v1';

const DEFAULT_ORG = 'org-default';
const IS_A_PASS = {
  error: 'is_a_pass',
  code: 'is_a_pass',
  message: 'A pass for a visitor cannot be changed like this: take it back, or give it another end.'
};

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const isAPass = () => refuse(409, IS_A_PASS.code, IS_A_PASS.message);
const access = () => require('./ServiceAccess');
const acl = () => require('./AclEngine');

/**
 * Two rules for each pass: nothing from it, and nothing to it. No clock is read, as in ServiceAccess.blocksOf: they hold
 * until the sweep takes the device away.
 */
async function rulesOf(organizationId, client = getPgPool()) {
  if (!isPostgres()) return [];
  const { rows } = await client.query(
    `SELECT id, overlay_ipv4 AS address, created_at FROM nodes
      WHERE pass_ends_at IS NOT NULL AND COALESCE(organization_id, '${DEFAULT_ORG}') = $1 AND overlay_ipv4 IS NOT NULL
      ORDER BY id`,
    [organizationId]
  );
  return rows.flatMap((node) =>
    shut(node, organizationId, 'One of the two is a pass for a visitor, which reaches its services only')
  );
}

/**
 * Nothing from a device and nothing to it, but for what services let in before. `pass` marks rules that nobody wrote and that
 * close no service: those of a pass, and of the entrance for links (ADR 0092). `why` is what the simulator says.
 */
function shut({ id, address, created_at }, organizationId, why) {
  const everything = '0.0.0.0/0';
  return [
    ['from', `${address}/32`, everything],
    ['to', everything, `${address}/32`]
  ].map(([way, source_cidr, destination_cidr]) => ({
    id: `pass-${id}-${way}`,
    pass: true,
    priority: ORDER,
    source_cidr,
    destination_cidr,
    protocol: 'ALL',
    port_start: null,
    port_end: null,
    action: 'DROP',
    description: why,
    enabled: true,
    organization_id: organizationId,
    created_at
  }));
}

/** Whether a gateway ends a pass when this server does not answer. NetmapService gives no pass to one that does not. */
const endsPasses = (gateway) => (gateway.node_capabilities || []).includes(CAPABILITY);

/** The running passes, or the one with this id. */
async function read(organizationId, { seesHidden, id = null }) {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.name, n.pass_ends_at, n.created_at, n.last_handshake_at, u.id AS maker_id, u.username AS maker,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name, 'kind', s.kind)
                                       ORDER BY LOWER(s.name), s.id)
                        FROM service_grants g JOIN services s ON s.id = g.service_id WHERE g.node_id = n.id), '[]') AS services
       FROM nodes n LEFT JOIN users u ON u.id = n.user_id
      WHERE n.pass_ends_at > NOW() AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ($2::text IS NULL OR n.id = $2)
      ORDER BY n.pass_ends_at, n.id`,
    [organizationId, id]
  );
  const visible = await access().visibleOf(organizationId, seesHidden);
  const { status } = require('./ProfileHandshake');
  return rows.map((n) => ({
    id: n.id,
    name: n.name,
    ends_at: n.pass_ends_at,
    created_at: n.created_at,
    created_by: n.maker_id ? { id: n.maker_id, name: n.maker } : null,
    online: status(n.last_handshake_at) === 'connected',
    last_seen_at: n.last_handshake_at,
    services: n.services.filter((s) => visible.has(s.id))
  }));
}

async function list(organizationId, actor) {
  const signed = await require('./SignedDeviceList').inUse(organizationId);
  const gateway = await ProfileGatewayService.defaultGateway(organizationId);
  const reason = signed ? 'signed_list' : !gateway ? 'no_gateway' : !endsPasses(gateway) ? 'gateway_too_old' : null;
  return { passes: await read(organizationId, actor), can_make: !reason, ...(reason && { reason }) };
}

/** A session that may still do this now, asked inside the transaction, as when any device is added. */
async function authorize(client, { user, organizationIdAtIssue }) {
  const actor = await EnrollmentService.authorizeConsole(client, user, organizationIdAtIssue);
  // The same question as the sweep asks, or it would take away at once what was made here.
  const { rows } = await client.query('SELECT runs_organisation($1, $2) AS runs', [actor.id, actor.organization_id]);
  if (!rows[0].runs) throw refuse(403, 'administrators_only', 'administrators only');
  return actor;
}

/** What asks more of a device than to reach one port: a whole home, or a screen, whose owner is told who asks. */
function requireForAPass(service) {
  const { NETWORK, SCREEN_PORT } = access();
  const screen = service.kind === 'desktop' && service.port === SCREEN_PORT && !service.lan_host;
  if (service.kind === NETWORK || screen)
    throw refuse(400, 'not_for_a_pass', `${service.name} cannot be given to a pass`);
}

/** The same when a service changes that a running pass has already. */
async function requireStillFit(client, service) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM service_grants g JOIN nodes n ON n.id = g.node_id WHERE g.service_id = $1 AND n.pass_ends_at IS NOT NULL LIMIT 1`,
    [service.id]
  );
  if (rowCount > 0) requireForAPass(service);
}

/**
 * A pass opens what was chosen when it was made. One that a stored rule or another subnet keeps from a service would show the
 * visitor a page that does not open, so it is not made. Asked with the device and its grants there.
 */
async function requireOpen(client, organizationId, address, services) {
  const rules = await acl().listRules(organizationId, client);
  const connected = await require('./AclImpact').connectedCompartments();
  for (const { id, name, compartment } of services) {
    const letIn = rules.some((r) => r.service_id === id && r.action === 'ACCEPT' && acl().covers(r, 'source', address));
    if (letIn && connected(compartment, `cmp-${organizationId}`)) continue;
    const why = letIn ? 'the subnet of its device is not connected' : 'a rule closes it';
    throw Object.assign(refuse(409, 'service_closed', `${name} would not open: ${why}`), { service: { id, name } });
  }
}

async function create(organizationId, { name, publicKey, presharedKey, serviceIds, minutes, gatewayId }, actor) {
  const made = await access().change(organizationId, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [EnrollmentService.LIFECYCLE_LOCK_ID]);
    const maker = await authorize(client, actor);
    // A gateway that takes only devices of a signed list would never let it in. Under the lock that a new list takes too.
    if (await require('./SignedDeviceList').inUse(organizationId, client)) {
      throw refuse(409, 'signed_list', 'the devices of this organization are on a signed list, and a pass cannot be');
    }
    const gateway = gatewayId
      ? await ProfileGatewayService.gatewayById(organizationId, gatewayId, client)
      : await ProfileGatewayService.defaultGateway(organizationId, client);
    if (!gateway) throw refuse(409, 'no_profile_gateway', 'this organization has no such gateway for profile devices');
    if (!endsPasses(gateway)) {
      throw refuse(409, 'gateway_too_old', 'the gateway has to be updated first: it would not end a pass by itself');
    }
    if (await ProfileDevices.keyInUse(publicKey, client)) {
      throw refuse(409, 'public_key_in_use', 'public_key is already in use');
    }
    const { rows: running } = await client.query(
      `SELECT COUNT(*)::int AS n FROM nodes WHERE pass_ends_at > NOW() AND COALESCE(organization_id, '${DEFAULT_ORG}') = $1`,
      [organizationId]
    );
    if (running[0].n >= MAX_PASSES) throw refuse(409, 'too_many_passes', `at most ${MAX_PASSES} passes at a time`);
    const services = [];
    // In one order, so that two of these never wait for each other.
    for (const id of [...new Set(serviceIds)].sort()) {
      const service = await access().requireService(client, organizationId, id, actor.seesHidden);
      requireForAPass(service);
      services.push(service);
    }
    const { rows: end } = await client.query("SELECT NOW() + $1::int * INTERVAL '1 minute' AS at", [minutes]);
    const device = await ProfileDevices.insert(client, {
      organizationId,
      makerId: maker.id,
      name,
      publicKey,
      gatewayId: gateway.id,
      more: { access_method: 'wireguard', pass_preshared_key: presharedKey, pass_ends_at: end[0].at }
    });
    for (const service of services) await writeGrant(client, service.id, device.id, maker.id);
    const { rows: hosts } = await client.query(
      `SELECT s.id, s.name, s.kind, n.overlay_ipv4 AS address, s.port, s.protocol,
              COALESCE(n.compartment_id, 'cmp-' || s.organization_id) AS compartment
         FROM services s JOIN nodes n ON n.id = s.node_id WHERE s.id = ANY($1) ORDER BY LOWER(s.name), s.id`,
      [services.map((s) => s.id)]
    );
    await requireOpen(client, organizationId, device.overlayIpv4, hosts);
    return { ...device, gateway, hosts: hosts.map(({ id, compartment, ...host }) => ({ service_id: id, ...host })) };
  });

  const { gateway } = made;
  await tell('PASS_CREATED', { ...made, organization_id: organizationId }, actor, {
    message: `${actor.user.username} made the pass ${made.name}`,
    metadata: { minutes, services: made.hosts.map((h) => h.service_id), gateway: gateway.id }
  });
  const [pass] = await read(organizationId, { seesHidden: actor.seesHidden, id: made.id });
  return {
    pass,
    profile: {
      address: made.overlayIpv4,
      server_public_key: ProfileDevices.wireguardKey(gateway.public_key),
      endpoint: gateway.profile_gateway_endpoint,
      allowed_ips: [...new Set(made.hosts.map((h) => `${h.address}/32`))]
    },
    open: made.hosts
  };
}

/** The end is read from the device, so that both are the same to the microsecond. */
async function writeGrant(client, serviceId, nodeId, makerId) {
  await client.query(
    `INSERT INTO service_grants (id, service_id, subject, node_id, expires_at, created_by)
     SELECT 'sgr-' || encode(gen_random_bytes(8), 'hex'), $1, 'device', id, pass_ends_at, $3 FROM nodes WHERE id = $2`,
    [serviceId, nodeId, makerId]
  );
  const { MAX_GRANTS } = access();
  const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM service_grants WHERE service_id = $1', [
    serviceId
  ]);
  if (rows[0].n > MAX_GRANTS) throw refuse(409, 'too_many_grants', `at most ${MAX_GRANTS} for one service`);
}

/** Another end, counted from now. One whose time is over stays over, also when no sweep has come by yet. */
async function setEnd(organizationId, id, minutes, actor) {
  const pass = await EnrollmentService.transaction(async (client) => {
    await authorize(client, actor);
    const { rows } = await client.query(
      `UPDATE nodes SET pass_ends_at = NOW() + $3::int * INTERVAL '1 minute', updated_at = NOW()
        WHERE id = $1 AND COALESCE(organization_id, '${DEFAULT_ORG}') = $2 AND pass_ends_at > clock_timestamp()
        RETURNING id, name, organization_id`,
      [id, organizationId, minutes]
    );
    if (rows.length === 0) throw refuse(404, 'no_such_pass', 'no such pass');
    await client.query(
      'UPDATE service_grants g SET expires_at = n.pass_ends_at FROM nodes n WHERE n.id = $1 AND g.node_id = n.id',
      [id]
    );
    await acl().bumpEpoch('acl', client);
    return rows[0];
  });
  await tell('PASS_END_CHANGED', pass, actor, {
    message: `${actor.user.username} gave the pass ${pass.name} another end`,
    metadata: { minutes }
  });
  return (await read(organizationId, { seesHidden: actor.seesHidden, id }))[0];
}

/**
 * Takes passes away as a device is removed: key revoked, row gone, its grants with it. For the caller's transaction,
 * which holds the lifecycle lock and moves the versions afterwards. Whoever comes second finds none.
 */
async function takeAway(client, where, params, { reason, actorId = null }) {
  const { rows } = await client.query(
    `SELECT id, name, user_id, organization_id, pass_ends_at, pass_ends_at <= NOW() AS time_is_over
       FROM nodes WHERE pass_ends_at IS NOT NULL AND ${where} ORDER BY id FOR UPDATE`,
    params
  );
  if (rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  await require('./RevocationEngine').revokeNodeKeys(ids, { reason, actorId, client });
  await client.query('DELETE FROM nodes WHERE id = ANY($1::text[])', [ids]);
  return rows;
}

async function takeBack(organizationId, id, actor) {
  const [pass] = await EnrollmentService.transaction(async (client) => {
    const { id: actorId } = await authorize(client, actor);
    const taken = await takeAway(
      client,
      `id = $1 AND COALESCE(organization_id, '${DEFAULT_ORG}') = $2`,
      [id, organizationId],
      {
        reason: 'pass_taken_back',
        actorId
      }
    );
    if (taken.length === 0) throw refuse(404, 'no_such_pass', 'no such pass');
    await acl().bumpEpoch('acl', client);
    return taken;
  });
  await gone('PASS_TAKEN_BACK', pass, actor, `${actor.user.username} took back the pass ${pass.name}`);
}

/**
 * Ends the passes whose time is over, and those of whoever does not run the organization any more: nobody is left to answer
 * for the visitor. Every instance runs it every few seconds. The lifecycle lock makes sure that one of them ends a pass, once.
 */
async function endExpired() {
  if (!isPostgres()) return 0;
  const over = `(pass_ends_at <= NOW() OR NOT runs_organisation(user_id, COALESCE(organization_id, '${DEFAULT_ORG}')))`;
  // Looked at first without the lock that every new device waits for.
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM nodes WHERE pass_ends_at IS NOT NULL AND ${over} LIMIT 1`
  );
  if (rowCount === 0) return 0;
  const ended = await require('../utils/retryDeadlock').retryDeadlock(() =>
    EnrollmentService.transaction(async (client) => {
      const taken = await takeAway(client, over, [], { reason: 'pass_ended' });
      if (taken.length > 0) await acl().bumpEpoch('acl', client);
      return taken;
    })
  );
  for (const pass of ended) {
    if (pass.time_is_over) await gone('PASS_ENDED', pass, null, `The pass ${pass.name} ended at its time`);
    else await gone('PASS_TAKEN_BACK', pass, null, `The pass ${pass.name} went with whoever made it`);
  }
  return ended.length;
}

const tell = (eventType, pass, actor, more) =>
  logAuditEvent({
    eventType,
    organizationId: pass.organization_id || DEFAULT_ORG,
    severity: 'info',
    actorUserId: actor?.user?.id,
    actorUsername: actor?.user?.username,
    targetId: pass.id,
    targetType: 'node',
    ipAddress: actor?.ipAddress,
    ...more
  });

async function gone(eventType, pass, actor, message) {
  await tell(eventType, pass, actor, { message, metadata: { ends_at: pass.pass_ends_at } });
  const { id, name, user_id, organization_id } = pass;
  await require('./TopologySync').broadcastNodeEvent('NODE_DELETE', { id, name, user_id, organization_id });
}

module.exports = {
  CAPABILITY,
  IS_A_PASS,
  MAX_MINUTES,
  MAX_PASSES,
  MAX_SERVICES,
  MIN_MINUTES,
  create,
  endExpired,
  isAPass,
  list,
  requireStillFit,
  rulesOf,
  setEnd,
  shut,
  takeBack
};
