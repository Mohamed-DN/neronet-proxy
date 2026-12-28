/**
 * The owner's signed list of devices (ADR 0047): kept and passed on, never made or judged here. What the control
 * plane checks of an upload only saves the owner from a mistake; the nodes are the ones that verify.
 *
 * It names every device, those in hidden groups (ADR 0098) as well. So a session gets it as its sight has the devices, and
 * never the list itself; the whole of it comes from the server alone (scripts/device-list.js).
 */

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { normalisePublicKeyHex } = require('../utils/crypto');
const AclEngine = require('./AclEngine');
const EnrollmentService = require('./EnrollmentService');
const { EXIT_ROLES } = require('./ExitService');
const { NONE, EVERYTHING, hiddenNode } = require('./HiddenGroups');

// What a node announces when it checks its peers against the list (pkg/control/types.go).
const CAPABILITY = 'signed-membership-v1';
// And when it knows the pages on the list as well (ADR 0064).
const PAGES_CAPABILITY = 'signed-pages-v1';
// And the home addresses of services (ADR 0067).
const HOME_ADDRESSES_CAPABILITY = 'signed-home-addresses-v2';
const CONTEXT = 'neronet/membership/v1';

class DeviceListError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The id of a VLESS device is a secret, so the list names its hash (membership.VLESSHash). */
const vlessHash = (uuid) =>
  crypto
    .createHash('sha256')
    .update(`neronet-vless\0${String(uuid).trim().toLowerCase()}`)
    .digest('hex');

/**
 * The devices that check the list and do not know what a capability stands for yet, when there is a service of that kind to
 * sign for. They would refuse a list that names one, and all the others on it with it, so home networks, web pages and
 * home addresses stay off it until these are updated.
 */
async function waitFor(orgId, sight, capability, kind) {
  const { rows } = await getPgPool().query(
    `SELECT COALESCE(w.name, w.id) AS name FROM nodes w
      WHERE COALESCE(w.organization_id, 'org-default') = $1 AND $2 = ANY(w.node_capabilities)
        AND NOT $3 = ANY(w.node_capabilities) AND NOT ${hiddenNode('w', '$4')}
        AND EXISTS (SELECT 1 FROM services s JOIN nodes n ON n.id = s.node_id
                     WHERE s.organization_id = $1 AND s.${kind} AND NOT ${hiddenNode('n', '$4')})
      ORDER BY 1`,
    [orgId, CAPABILITY, capability, sight]
  );
  return rows.map((r) => r.name);
}
const homesWaitFor = (orgId, sight) =>
  waitFor(orgId, sight, require('./WholeNetwork').CAPABILITY, 'lan_network IS NOT NULL');
const pagesWaitFor = (orgId, sight) => waitFor(orgId, sight, PAGES_CAPABILITY, 'page');
const homeAddressesWaitFor = (orgId, sight) => waitFor(orgId, sight, HOME_ADDRESSES_CAPABILITY, 'home_address');

/** The organisation's devices as the owner's tool reads them (membership.Device), without empty fields. No pass: it ends. */
async function devicesOf(orgId, sight) {
  // NetmapService requires this module.
  const { goIPNetToCidr } = require('./NetmapService');
  const RouteEngine = require('./RouteEngine');
  const { rows } = await getPgPool().query(
    `SELECT id, name, public_key, overlay_ipv4, overlay_ipv6, role, device_kind, profile_gateway_endpoint, access_method,
            vless_uuid, is_quarantined, node_capabilities, lan_networks
       FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1 AND pass_ends_at IS NULL
        AND NOT ${hiddenNode('nodes', '$2')} ORDER BY id`,
    [orgId, sight]
  );
  const routes = new Map();
  for (const route of await RouteEngine.listRoutes()) {
    const network = RouteEngine.cidrToGoIPNet(route.network_cidr);
    const peers = typeof route.routing_peers === 'string' ? JSON.parse(route.routing_peers) : route.routing_peers || [];
    for (const { node_id: id } of network ? peers : []) {
      const list = routes.get(id) || routes.set(id, []).get(id);
      const cidr = goIPNetToCidr(network);
      if (!list.includes(cidr)) list.push(cidr);
    }
  }
  // A home network travels to whichever of its devices carries it (ADR 0061), and the owner signs for all of them.
  const homes = await getPgPool().query(
    `SELECT c.node_id, s.mapped_network FROM service_carriers c JOIN services s ON s.id = c.service_id
       JOIN nodes n ON n.id = s.node_id WHERE s.organization_id = $1 AND NOT ${hiddenNode('n', '$2')}`,
    [orgId, sight]
  );
  const signs = (await homesWaitFor(orgId, sight)).length === 0;
  for (const { node_id: id, mapped_network: range } of signs ? homes.rows : [])
    routes.set(id, [...(routes.get(id) || []), range]);
  const pages = new Map();
  if ((await pagesWaitFor(orgId, sight)).length === 0) {
    const { pagesOf } = require('./DoorPages');
    for (const n of rows) {
      const own = await pagesOf(n);
      if (own.length > 0)
        pages.set(
          n.id,
          own.map(({ id, ...page }) => page)
        );
    }
  }
  // Nodes know private addresses only, and refuse a list with another whole.
  const homeAddresses = new Map();
  if ((await homeAddressesWaitFor(orgId, sight)).length === 0) {
    const { rows: at } = await getPgPool().query(
      `SELECT node_id, json_agg(json_build_object('at', lan_host || ':' || lan_port, 'port', port)
                                ORDER BY lan_host, lan_port) AS homes FROM services
        WHERE organization_id = $1 AND home_address
          AND lan_host::inet <<= ANY('{10.0.0.0/8,172.16.0.0/12,192.168.0.0/16}'::inet[]) GROUP BY node_id`,
      [orgId]
    );
    for (const { node_id: id, homes: own } of at) homeAddresses.set(id, own);
  }
  return rows.flatMap((n) => {
    const key = normalisePublicKeyHex(n.public_key);
    if (!key) return [];
    const profile = n.device_kind === 'profile';
    return [
      {
        node_id: n.id,
        ...(n.name ? { name: n.name } : {}),
        public_key_hex: key.toLowerCase(),
        addresses: [
          ...(n.overlay_ipv4 ? [`${n.overlay_ipv4}/32`] : []),
          ...(n.overlay_ipv6 ? [`${n.overlay_ipv6}/128`] : [])
        ],
        ...(routes.has(n.id) ? { routes: routes.get(n.id).sort() } : {}),
        ...(!profile && EXIT_ROLES.includes(n.role) ? { exit: true } : {}),
        ...(profile ? { profile: true } : {}),
        ...(!profile && n.profile_gateway_endpoint ? { gateway: true } : {}),
        ...(n.access_method === 'vless-reality' && n.vless_uuid ? { vless_sha256: vlessHash(n.vless_uuid) } : {}),
        ...(pages.has(n.id) ? { pages: pages.get(n.id) } : {}),
        ...(homeAddresses.has(n.id) ? { homes: homeAddresses.get(n.id) } : {}),
        ...(n.is_quarantined ? { held: true } : {})
      }
    ];
  });
}

const stored = async (orgId, client = getPgPool()) =>
  (await client.query('SELECT * FROM organization_device_lists WHERE organization_id = $1', [orgId])).rows[0] || null;

/** Whether the devices are held to a list: one is here, or a node checks one. Nodes keep theirs when it is removed here. */
async function inUse(orgId, client = getPgPool()) {
  const { rows } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM organization_device_lists WHERE organization_id = $1)
         OR EXISTS (SELECT 1 FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1
                     AND $2 = ANY(node_capabilities)) AS used`,
    [orgId, CAPABILITY]
  );
  return rows[0].used;
}

/**
 * Whether the list here has the home address of a service as the service is now, for a page to say that it has to be signed
 * again. Null without a list. `waits` are the devices to update before that.
 */
async function homesOnList(orgId, sight = NONE) {
  const list = await stored(orgId);
  if (!list) return null;
  const { cidrContains } = require('./AclEngine');
  const some = (list, is) => Array.isArray(list) && list.some(is);
  const { devices } = read(list.bundle);
  return {
    waits: await homeAddressesWaitFor(orgId, sight),
    /** As List.homeOf and List.Shares of the nodes decide (pkg/membership). */
    has(service) {
      const own = devices.find((d) => d?.node_id === service.node_id);
      const isIt = (h) => h?.at === `${service.lan_host}:${service.lan_port}`;
      const isBehind = (h) => h?.port === service.port;
      if (some(own?.homes, isBehind)) return some(own.homes, (h) => isBehind(h) && isIt(h));
      // One that is turned off matters only where its port is signed for something else.
      if (!service.home_address) return true;
      return !devices.some((d) => some(d?.homes, isIt)) && some(own?.routes, (r) => cidrContains(r, service.lan_host));
    }
  };
}

/**
 * Of these ids on the list, those that a session may hear are no longer among the devices: it sees the device, or could
 * when it was removed. An id that says nothing here is not told either, or that would tell it from a hidden one.
 */
async function knownGone(ids, sight) {
  const { rows } = await getPgPool().query(
    `SELECT u.id FROM unnest($1::text[]) u(id) LEFT JOIN nodes n ON n.id = u.id
      WHERE CASE WHEN n.id IS NOT NULL THEN NOT ${hiddenNode('n', '$2')}
            ELSE EXISTS (SELECT 1 FROM removed_node_keys r WHERE r.node_id = u.id)
             AND NOT EXISTS (SELECT 1 FROM hidden_gone g WHERE g.id = u.id AND NOT EXISTS (
                   SELECT 1 FROM hidden_openings o WHERE o.compartment_id = g.compartment_id AND o.place::text = $2)) END`,
    [ids, sight]
  );
  return new Set(rows.map((r) => r.id));
}

/** What the list here does not say yet: devices that joined, changed or went since the owner signed it. */
async function waiting(orgId, list, devices, sight) {
  const signed = new Map(read(list.bundle).devices.map((d) => [d?.node_id, d]));
  const named = (d) => d.name || d.node_id;
  // A list from the server is not out of date only because it leaves off, for a hidden device, what this sight would sign.
  const whole = sight === EVERYTHING ? devices : await devicesOf(orgId, EVERYTHING);
  const same = new Map(whole.map(({ held, ...d }) => [d.node_id, d]));
  const out = { new: [], changed: [], removed: [] };
  for (const { held, ...d } of devices) {
    if (held) continue;
    const was = signed.get(d.node_id);
    signed.delete(d.node_id);
    if (!was) out.new.push(named(d));
    else if (!isDeepStrictEqual(was, d) && !isDeepStrictEqual(was, same.get(d.node_id))) out.changed.push(named(d));
  }
  const gone = sight === EVERYTHING ? null : await knownGone([...signed.keys()].map(String), sight);
  for (const d of signed.values()) if (d && (!gone || gone.has(String(d.node_id)))) out.removed.push(String(named(d)));
  return out;
}

/** The devices that say they check their peers against the list. */
async function checkedBy(orgId, sight) {
  const { rows } = await getPgPool().query(
    `SELECT COALESCE(n.name, n.id) AS name FROM nodes n
      WHERE COALESCE(n.organization_id, 'org-default') = $1 AND $2 = ANY(n.node_capabilities)
        AND NOT ${hiddenNode('n', '$3')} ORDER BY 1`,
    [orgId, CAPABILITY, sight]
  );
  return rows.map((r) => r.name);
}

/**
 * Everything the owner needs to sign the next list, as `sight` has it. The list that is here is only for the server: a
 * session gets its serial and the ids of its keys, which is what the owner's tool warns by.
 */
async function exportFor(orgId, sight = NONE) {
  const list = await stored(orgId);
  const devices = await devicesOf(orgId, sight);
  return {
    organization_id: orgId,
    serial: list ? Number(list.serial) : null,
    uploaded_at: list ? list.uploaded_at.toISOString() : null,
    signed_by: list ? JSON.parse(list.bundle).signatures.map((s) => String(s?.key_id)) : [],
    bundle: list && sight === EVERYTHING ? list.bundle : '',
    devices,
    waiting: list ? await waiting(orgId, list, devices, sight) : null,
    checked_by: await checkedBy(orgId, sight),
    homes_wait_for: await homesWaitFor(orgId, sight),
    pages_wait_for: await pagesWaitFor(orgId, sight),
    home_addresses_wait_for: await homeAddressesWaitFor(orgId, sight)
  };
}

function read(bundle) {
  try {
    const { context, payload, signatures } = JSON.parse(bundle);
    const list = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    if (context !== CONTEXT || !Array.isArray(signatures) || signatures.length === 0 || !Array.isArray(list.devices)) {
      throw new Error('not a list');
    }
    return list;
  } catch {
    throw new DeviceListError(400, 'invalid_list', 'bundle must be the file that neronet-sign members wrote');
  }
}

async function put(orgId, bundle, actor, ip) {
  if (typeof bundle !== 'string') throw new DeviceListError(400, 'invalid_list', 'bundle must be text');
  const list = read(bundle);
  if (list.organization !== orgId) {
    throw new DeviceListError(409, 'other_organization', 'This list was signed for another organization');
  }
  if (!Number.isSafeInteger(list.serial) || list.serial < 1) {
    throw new DeviceListError(400, 'invalid_list', 'The list has no usable serial');
  }
  const { saved, row } = await EnrollmentService.transaction(async (client) => {
    const res = await client.query(
      `INSERT INTO organization_device_lists AS l (organization_id, serial, bundle, uploaded_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id) DO UPDATE SET serial = EXCLUDED.serial, bundle = EXCLUDED.bundle,
         uploaded_by = EXCLUDED.uploaded_by, uploaded_at = NOW() WHERE l.serial < EXCLUDED.serial`,
      [orgId, list.serial, bundle, actor.id]
    );
    if (res.rowCount > 0) {
      // The nodes let in nobody who is not on it, and a pass cannot be (ADR 0090): the sweep takes it away.
      await client.query(
        `UPDATE nodes SET pass_ends_at = NOW()
          WHERE pass_ends_at > NOW() AND COALESCE(organization_id, 'org-default') = $1`,
        [orgId]
      );
      await AclEngine.bumpEpoch('acl', client);
    }
    return { saved: res.rowCount > 0, row: await stored(orgId, client) };
  });
  // The same list once more is not a mistake: the first answer may have been lost.
  if (row.bundle !== bundle) {
    throw new DeviceListError(
      409,
      'older_list',
      'A list at least as new is already here; nodes would refuse this one. If that list is not yours, delete it first'
    );
  }
  if (saved) {
    // Not how many devices: the readers of the log would know how many of them they do not see.
    audit('DEVICE_LIST_UPLOADED', orgId, actor, ip, `Signed device list ${list.serial}`);
  }
  return { serial: list.serial, uploaded_at: row.uploaded_at.toISOString(), devices: list.devices.length };
}

/** Nodes keep the list they have. This only stops the control plane from sending it to new ones. */
async function remove(orgId, actor, ip) {
  const gone = await getPgPool().query('DELETE FROM organization_device_lists WHERE organization_id = $1', [orgId]);
  if (gone.rowCount === 0) return false;
  audit('DEVICE_LIST_REMOVED', orgId, actor, ip, 'The signed device list was removed from the control plane');
  return true;
}

function audit(eventType, orgId, actor, ip, message) {
  logAuditEvent({
    eventType,
    organizationId: orgId,
    severity: 'warn',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: orgId,
    targetType: 'organization',
    message,
    ipAddress: ip
  });
}

/** The list for a node that asks for it, or null. */
async function forNode(orgId, capabilities) {
  if (!Array.isArray(capabilities) || !capabilities.includes(CAPABILITY)) return null;
  return (await stored(orgId))?.bundle ?? null;
}

module.exports = { CAPABILITY, PAGES_CAPABILITY, DeviceListError, inUse, homesOnList, exportFor, put, remove, forNode };
