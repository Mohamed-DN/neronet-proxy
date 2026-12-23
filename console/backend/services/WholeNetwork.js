/**
 * Whole home networks (ADR 0061): a service (ADR 0053) that stands for everything in a network, not for one port.
 *
 * Most homes have the same addresses, so each network gets a range of the mesh of its own, and the device that carries
 * it translates one to one (pkg/dataplane/lan.go). No access rule can name such an address for a device, so what the
 * stored rules say about it travels with the list of who may use it.
 */
const net = require('net');
const { getPgPool, isPostgres } = require('../db/index');
const { slugLabel, effectiveSearchDomain } = require('../utils/meshNames');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { hasPlaceFor } = require('./HomeNetwork');

/** What a node that knows whole networks reports. The consent to carry one is nodes.lan_whole. */
const CAPABILITY = 'lan-network-v1';
/** The ranges come from here. No device gets an address in it (utils/crypto.js). */
const POOL_FIRST_OCTET = 112;
const POOL_OCTETS = 16;
/** The largest network that is carried whole, as the node says too. */
const SHORTEST_PREFIX = 16;
const MAX_NAMES = 100;
const MAX_CARRIERS = 8;
/** A device reports every 15 seconds. After three that did not come another one of the home takes over. */
const GONE_AFTER_MS = 50_000;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const acl = () => require('./AclEngine');

const toInt = (address) => address.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const toAddress = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');
const split = (cidr) => {
  const [address, bits = '32'] = String(cidr).split('/');
  const size = 2 ** (32 - Number(bits));
  const first = Math.floor(toInt(address) / size) * size;
  return { first, size, bits: Number(bits), last: first + size - 1 };
};
const within = (outer, inner) => {
  const [o, i] = [split(outer), split(inner)];
  return o.first <= i.first && i.last <= o.last;
};

/** The network as it is written everywhere, or a refusal. */
function parseNetwork(value) {
  const [address, bits, ...rest] = String(value ?? '').split('/');
  if (rest.length > 0 || !net.isIPv4(address) || !/^\d{1,2}$/.test(bits || '') || Number(bits) > 32) {
    throw refuse(400, 'invalid_network', 'lan_network must be a network such as 192.168.1.0/24');
  }
  if (Number(bits) < SHORTEST_PREFIX) {
    throw refuse(400, 'network_too_large', `a network of at most /${SHORTEST_PREFIX} can be opened whole`);
  }
  return `${toAddress(split(value).first)}/${Number(bits)}`;
}

/** The names of the things in a network: what a person types, and the address at home it stands for. */
function parseNames(value, network) {
  if (!Array.isArray(value) || value.length > MAX_NAMES) {
    throw refuse(400, 'invalid_names', `lan_names must be a list of at most ${MAX_NAMES}`);
  }
  const names = value.map((entry) => {
    const { name, host } = entry && typeof entry === 'object' ? entry : {};
    const label = typeof name === 'string' && name.length <= 64 ? slugLabel(name) : '';
    if (!label) throw refuse(400, 'invalid_names', 'each name needs a letter or a digit, and at most 64 characters');
    if (typeof host !== 'string' || !net.isIPv4(host) || !hasPlaceFor(network, host)) {
      throw refuse(400, 'outside_home_network', `the address of ${label} is not in ${network}`);
    }
    return { name: label, host };
  });
  if (new Set(names.map((n) => n.name)).size !== names.length) {
    throw refuse(400, 'invalid_names', 'two things have the same name');
  }
  return names;
}

/** The address in the mesh that stands for one at home. */
const mapped = (service, host) =>
  toAddress(split(service.mapped_network).first + (toInt(host) - split(service.lan_network).first));

/**
 * A free range for a network. The last two numbers stay those of home where they can, so that 192.168.1.50 is
 * 100.112.1.50 in one home and 100.113.1.50 in the next. The caller holds the policy lock.
 */
async function rangeFor(client, network) {
  const { first, size, bits } = split(network);
  const { rows } = await client.query('SELECT mapped_network FROM services WHERE mapped_network IS NOT NULL');
  const taken = rows.map((r) => split(r.mapped_network));
  const base = toInt(`100.${POOL_FIRST_OCTET}.0.0`);
  const free = (at) => taken.every((t) => t.last < at || at + size - 1 < t.first);
  for (let home = 0; home < POOL_OCTETS; home++) {
    const at = base + home * 65536 + (first % 65536);
    if (free(at)) return `${toAddress(at)}/${bits}`;
  }
  for (let at = base; at < base + POOL_OCTETS * 65536; at += size) {
    if (free(at)) return `${toAddress(at)}/${bits}`;
  }
  throw refuse(409, 'no_range_left', 'there is no range left for another network of this size');
}

/** Whether a device carries this network for whoever runs it: it said so, and named the network or one around it. */
const offers = (node, network) =>
  Boolean(node.lan_whole) &&
  (node.node_capabilities || []).includes(CAPABILITY) &&
  (node.lan_networks || []).some((offered) => within(offered, network));

/** Checks that a device may carry a network, and does so in no other service yet. The caller holds its row. */
async function requireOffer(client, nodeId, network, serviceId = '') {
  const { rows } = await client.query('SELECT lan_whole, lan_networks, node_capabilities FROM nodes WHERE id = $1', [
    nodeId
  ]);
  if (!offers(rows[0] || {}, network)) {
    throw refuse(409, 'network_not_offered', `this device does not open ${network} whole`);
  }
  const { rows: same } = await client.query(
    `SELECT s.name FROM service_carriers c JOIN services s ON s.id = c.service_id
      WHERE c.node_id = $1 AND s.lan_network && $2::cidr AND s.id <> $3 LIMIT 1`,
    [nodeId, network, serviceId]
  );
  if (same.length > 0) throw refuse(409, 'network_has_service', `this device already opens it as ${same[0].name}`);
}

/** Two homes with one name would share the names of their things. */
async function requireOwnName(client, organizationId, name, serviceId = '') {
  const label = slugLabel(name);
  if (!label) throw refuse(400, 'invalid_name', 'the name of a home needs a letter from a to z or a digit');
  const { rows } = await client.query(
    'SELECT name FROM services WHERE organization_id = $1 AND lan_network IS NOT NULL AND id <> $2',
    [organizationId, serviceId]
  );
  if (rows.some((r) => slugLabel(r.name) === label)) {
    throw refuse(409, 'network_name_taken', 'another home already has this name');
  }
}

/** The fields of a new network, as ServiceAccess stores them. */
async function placed(client, organizationId, fields) {
  const network = parseNetwork(fields.lan_network);
  await requireOwnName(client, organizationId, fields.name);
  await requireOffer(client, fields.node_id, network);
  return {
    ...fields,
    protocol: 'ALL',
    port: null,
    lan_host: null,
    lan_port: null,
    lan_network: network,
    lan_names: parseNames(fields.lan_names ?? [], network),
    mapped_network: await rangeFor(client, network)
  };
}

const addCarrierRow = (client, serviceId, nodeId) =>
  client.query('INSERT INTO service_carriers (service_id, node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
    serviceId,
    nodeId
  ]);

/** Another device of the same home, which takes over when the one that carries the network is gone. */
async function addCarrier(client, service, nodeId) {
  if (!service.lan_network) throw refuse(400, 'not_a_network', 'this service is not a whole network');
  await requireOffer(client, nodeId, service.lan_network, service.id);
  const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM service_carriers WHERE service_id = $1', [
    service.id
  ]);
  if (rows[0].n >= MAX_CARRIERS) throw refuse(409, 'too_many_devices', `at most ${MAX_CARRIERS} devices for one home`);
  await addCarrierRow(client, service.id, nodeId);
}

async function removeCarrier(client, service, nodeId) {
  if (!service.lan_network) throw refuse(400, 'not_a_network', 'this service is not a whole network');
  const { rows } = await client.query(
    'SELECT node_id FROM service_carriers WHERE service_id = $1 ORDER BY created_at',
    [service.id]
  );
  const others = rows.filter((r) => r.node_id !== nodeId);
  if (others.length === rows.length) throw refuse(404, 'no_such_device', 'this device does not carry the network');
  if (others.length === 0) throw refuse(409, 'last_device', 'without this device the network cannot be reached');
  await client.query('DELETE FROM service_carriers WHERE service_id = $1 AND node_id = $2', [service.id, nodeId]);
  if (service.node_id === nodeId) {
    await client.query('UPDATE services SET node_id = $2, updated_at = NOW() WHERE id = $1', [
      service.id,
      others[0].node_id
    ]);
  }
}

/**
 * What the stored rules say to one device about one network, in their order, as rules on the mapped range. An empty
 * list is a yes to everything, because being on the list of the service is the grant. Null is a no to everything.
 *
 * A rule counts where it names the addresses at home or those of the mesh. One for every port of the device that carries
 * the network counts for all of it: whoever is kept away from that device does not get past it either.
 */
function rulesFor(stored, source, service, carriers) {
  const { cidrContains, portRangeOf } = acl();
  const whole = service.mapped_network;
  const out = [];
  for (const rule of stored) {
    const protocol = String(rule.protocol || 'ALL').toUpperCase();
    if (!cidrContains(rule.source_cidr, source) || protocol === 'ICMP') continue;
    const action = String(rule.action).toUpperCase() === 'ACCEPT' ? 'ACCEPT' : 'DROP';
    const { start, end } = portRangeOf(rule);
    const everything = protocol === 'ALL' && start === 0 && end === 65535;
    const names = (address) => cidrContains(rule.destination_cidr, address);
    const parts = new Set();
    if (everything && carriers.length > 0 && (action === 'DROP' ? carriers.some(names) : carriers.every(names))) {
      parts.add(whole);
    }
    if (within(rule.destination_cidr, whole)) parts.add(whole);
    else if (within(whole, rule.destination_cidr)) parts.add(rule.destination_cidr);
    if (within(rule.destination_cidr, service.lan_network)) parts.add(whole);
    else if (within(service.lan_network, rule.destination_cidr)) {
      const { first, bits } = split(rule.destination_cidr);
      parts.add(`${mapped(service, toAddress(first))}/${bits}`);
    }
    for (const cidr of parts.has(whole) ? [whole] : parts) {
      out.push({ cidr, protocol, port_start: start, port_end: end, action });
    }
    if (everything && parts.has(whole)) {
      if (action === 'DROP' && !out.some((r) => r.action === 'ACCEPT')) return null;
      break; // no later rule is ever asked
    }
  }
  // Rules that only let in say nothing the list has not said.
  return out.some((r) => r.action === 'DROP') ? out : [];
}

/**
 * The networks of an organisation as they are in force: who carries each now, and who may use it under which rules.
 *
 * No clock is read here: a grant counts until the sweep removes it, and the carrier is the stored one, because two
 * builds at one version of the netmap must be the same document.
 */
async function planOf(organizationId, client = getPgPool()) {
  if (!isPostgres()) return [];
  const org = organizationId || 'org-default';
  const { rows: services } = await client.query(
    `SELECT s.*, n.lan_whole, n.lan_networks, n.node_capabilities, n.is_quarantined, o.search_domain, o.slug AS org_slug,
            ARRAY(SELECT c.node_id FROM service_carriers c WHERE c.service_id = s.id ORDER BY c.node_id)::text[] AS carriers
       FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
      WHERE s.organization_id = $1 AND s.lan_network IS NOT NULL ORDER BY s.mapped_network`,
    [org]
  );
  if (services.length === 0) return [];
  const { rows: grants } = await client.query(
    'SELECT service_id, subject, user_id, node_id FROM service_grants WHERE service_id = ANY($1) ORDER BY id',
    [services.map((s) => s.id)]
  );
  const { rows: nodes } = await client.query(
    `SELECT id, overlay_ipv4 AS address, is_quarantined,
            COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) AS compartment
       FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1 AND overlay_ipv4 IS NOT NULL ORDER BY id`,
    [org]
  );
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const people = await require('./DevicePersonService').peopleOf(org, client);
  const connected = await require('./AclImpact').connectedCompartments();
  const stored = (await acl().listRules(org, client)).filter((r) => !r.service_id);
  return services.map((service) => {
    const given = grants.filter((g) => g.service_id === service.id);
    const admits = (node) =>
      given.some(
        (g) =>
          g.subject === 'everyone' ||
          (g.subject === 'user' ? people.get(node.id)?.person_id === g.user_id : g.node_id === node.id)
      );
    const host = byId.get(service.node_id);
    const carriers = service.carriers.map((id) => byId.get(id)?.address).filter(Boolean);
    const open = !service.is_quarantined && Boolean(host) && offers(service, service.lan_network);
    const clients = new Map();
    for (const node of open ? nodes : []) {
      if (node.id === service.node_id || node.is_quarantined || !admits(node)) continue;
      if (!connected(host.compartment, node.compartment)) continue;
      const rules = rulesFor(stored, node.address, service, carriers);
      if (rules) clients.set(node.id, { address: node.address, rules });
    }
    const suffix = `${slugLabel(service.name)}.${effectiveSearchDomain(service.search_domain, service.org_slug)}`;
    return {
      id: service.id,
      carrier: service.node_id,
      carriers: service.carriers,
      open,
      network: service.lan_network,
      mapped: service.mapped_network,
      names: service.lan_names.map(({ name, host: at }) => ({
        name: `${name}.${suffix}`,
        address: mapped(service, at)
      })),
      clients
    };
  });
}

/** What a device may use, as its node or its gateway is told. */
const accessOf = (plan, nodeId) =>
  plan
    .filter((n) => n.clients.has(nodeId))
    .map((n) => ({
      mapped: n.mapped,
      ...(n.clients.get(nodeId).rules.length > 0 ? { rules: n.clients.get(nodeId).rules } : {}),
      ...(n.names.length > 0 ? { names: n.names } : {})
    }));

/** What a device carries, with everybody who may use it. */
const carriedBy = (plan, nodeId) =>
  plan
    .filter((n) => n.open && n.carrier === nodeId)
    .map((n) => ({
      network: n.network,
      mapped: n.mapped,
      clients: [...n.clients].map(([id, { address, rules }]) => ({
        node_id: id,
        addresses: [address],
        ...(rules.length > 0 ? { rules } : {})
      }))
    }));

/** When each device was last heard, in milliseconds: the stored time, or the newer one that is not written yet. */
async function lastHeard(nodes) {
  const live = await require('./HeartbeatBuffer').readLive(nodes.map((n) => n.id));
  return new Map(
    nodes.map((n) => {
      const times = [n.last_heartbeat, live.get(n.id)?.last_heartbeat].map((t) => (t ? new Date(t).getTime() : 0));
      return [n.id, Math.max(...times)];
    })
  );
}

/**
 * Gives a network to another device of its home when the one that carries it is gone or no longer offers it. It stays
 * there when the first one comes back: every move ends the open connections. Returns what moved.
 */
async function takeOver(now = Date.now()) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT s.id AS service_id, s.name, s.organization_id, s.node_id AS carrier, s.lan_network, c.node_id AS id,
            n.name AS node_name, n.last_heartbeat, n.is_quarantined, n.lan_whole, n.lan_networks, n.node_capabilities
       FROM services s JOIN service_carriers c ON c.service_id = s.id JOIN nodes n ON n.id = c.node_id
      WHERE (SELECT COUNT(*) FROM service_carriers o WHERE o.service_id = s.id) > 1
      ORDER BY s.id, c.created_at, c.node_id`
  );
  if (rows.length === 0) return [];
  const heard = await lastHeard(rows);
  const fit = (n) => !n.is_quarantined && offers(n, n.lan_network) && now - heard.get(n.id) < GONE_AFTER_MS;
  const wanted = [];
  for (const serviceId of new Set(rows.map((r) => r.service_id))) {
    const devices = rows.filter((r) => r.service_id === serviceId);
    const current = devices.find((d) => d.id === d.carrier);
    const next = devices.find(fit);
    if ((current && fit(current)) || !next) continue;
    wanted.push({ ...next, from: current?.node_name });
  }
  if (wanted.length === 0) return [];
  return retryDeadlock(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const moved = [];
      for (const next of wanted) {
        // Only from where it was: another instance of the server may have moved it meanwhile.
        const done = await client.query('UPDATE services SET node_id = $2 WHERE id = $1 AND node_id = $3', [
          next.service_id,
          next.id,
          next.carrier
        ]);
        if (done.rowCount > 0) moved.push(next);
      }
      if (moved.length > 0) await acl().bumpEpoch('acl', client);
      await client.query('COMMIT');
      return moved;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

module.exports = {
  CAPABILITY,
  parseNames,
  mapped,
  rulesFor,
  placed,
  requireOwnName,
  addCarrierRow,
  addCarrier,
  removeCarrier,
  offers,
  planOf,
  accessOf,
  carriedBy,
  lastHeard,
  takeOver,
  within,
  GONE_AFTER_MS
};
