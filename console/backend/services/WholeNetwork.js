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
const { normalisePublicKeyHex } = require('../utils/crypto');
const { lastEnd } = require('../utils/ends');
const { hasPlaceFor } = require('./HomeNetwork');
const { NONE, hiddenNode } = require('./HiddenGroups');
const { NOT_FREE } = require('../utils/deviceName');

/** What a node that knows whole networks reports. The consent to carry one is nodes.lan_whole. */
const CAPABILITY = 'lan-network-v1';
/** The ranges come from here. No device gets an address in it (utils/crypto.js). */
const POOL_FIRST_OCTET = 112;
const POOL_OCTETS = 16;
/** The last part of it is for the services of one port (ADR 0065). */
const HOME_OCTETS = POOL_OCTETS - 1;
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
    throw refuse(400, 'invalid_network', 'lan_network must be a network such as 192.168.7.0/24');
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
 * A free range for a network. The last two numbers stay those of home where they can, so that 192.168.7.60 is
 * 100.112.7.60 in one home and 100.113.7.60 in the next. The caller holds the policy lock.
 */
async function rangeFor(client, network) {
  const { first, size, bits } = split(network);
  // A device that was brought along with an address of its own can sit where homes get theirs.
  const { rows } = await client.query(
    `SELECT mapped_network::text AS range FROM services WHERE mapped_network IS NOT NULL
      UNION ALL SELECT overlay_ipv4 FROM nodes WHERE overlay_ipv4 LIKE '100.1__.%'`
  );
  const taken = rows.map((r) => split(r.range));
  const base = toInt(`100.${POOL_FIRST_OCTET}.0.0`);
  const free = (at) => taken.every((t) => t.last < at || at + size - 1 < t.first);
  for (let home = 0; home < HOME_OCTETS; home++) {
    const at = base + home * 65536 + (first % 65536);
    if (free(at)) return `${toAddress(at)}/${bits}`;
  }
  for (let at = base; at < base + HOME_OCTETS * 65536; at += size) {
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
    throw refuse(409, 'network_name_taken', NOT_FREE);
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
  if (service.node_id === nodeId) {
    const { rows: next } = await client.query('SELECT next_home_carrier($1, $2) AS id', [service.id, nodeId]);
    if (!next[0].id) throw refuse(409, 'other_place', 'the other devices of this network are in another place now');
    await client.query('UPDATE services SET node_id = $2, updated_at = NOW() WHERE id = $1', [service.id, next[0].id]);
  }
  await client.query('DELETE FROM service_carriers WHERE service_id = $1 AND node_id = $2', [service.id, nodeId]);
}

/**
 * How closely a rule names a home. What closes more closely than an earlier rule opens still counts: "let everybody at
 * this device" says nothing about the router at home that a later rule closes.
 */
const DEVICES = 0; // the device that carries the home, or the addresses of the mesh with those of homes among them
const AROUND = 1; // the network at home among others, or everything
const HOME = 2; // this home, or something in it

/** What one rule says about a home, on the mapped range, whoever it is for. */
function readRule(rule, service, { mapped: range, home, devices }) {
  const { parseCidr, portRangeOf } = acl();
  const protocol = String(rule.protocol || 'ALL').toUpperCase();
  // A group is devices, never a part of a home.
  const to = rule.destination_group_id ? null : parseCidr(rule.destination_cidr);
  if (rule.enabled === false || protocol === 'ICMP' || (!to && !rule.destination_group_id)) return [];
  const { start, end } = portRangeOf(rule);
  const action = String(rule.action).toUpperCase() === 'ACCEPT' ? 'ACCEPT' : 'DROP';
  const everything = protocol === 'ALL' && start === 0 && end === 65535;
  const said = (cidr, level) => ({
    rule,
    level,
    all: everything && cidr === service.mapped_network,
    says: { cidr, protocol, port_start: start, port_end: end, action }
  });
  const holds = (outer, inner) => outer.first <= inner.first && inner.last <= outer.last;
  const part = (at) => {
    const first = range.first + (to.first - at.first);
    return `${toAddress(first)}/${32 - Math.log2(to.last - to.first + 1)}`;
  };
  if (to) {
    const inside = [home, range].filter((at) => holds(at, to)).map((at) => said(part(at), HOME));
    if (inside.length > 0) return inside;
    if (holds(to, home)) return [said(service.mapped_network, AROUND)];
    if (holds(to, range)) return [said(service.mapped_network, DEVICES)];
  }
  // Whoever is kept away from the device altogether does not get past it either. A single port of it is no port of the home.
  const named = devices.filter((address) => acl().covers(rule, 'destination', address)).length;
  const counts = action === 'DROP' ? named > 0 : named > 0 && named === devices.length;
  return everything && counts ? [said(service.mapped_network, DEVICES)] : [];
}

/**
 * What the stored rules say to each device about one network: a function of its address. `rules` are in the order the
 * nodes ask them, on the mapped range. An empty list is a yes to everything, because being on the list of the service
 * is the grant. Null is a no to everything, and `by` the rule that says it.
 *
 * The rules are read once here, and those that do not touch the home are gone before the first device is looked at.
 */
function judgeOf(stored, service, carriers) {
  const about = {
    mapped: split(service.mapped_network),
    home: split(service.lan_network),
    devices: carriers
  };
  const read = stored.flatMap((rule) => readRule(rule, service, about));
  const asks = (rule, source) => acl().covers(rule, 'source', source);
  return (source) => {
    const out = [];
    let opened = false; // by a rule that names the home less closely than one can
    for (const entry of read) {
      if (!asks(entry.rule, source)) continue;
      if (!opened) {
        opened = entry.says.action === 'ACCEPT' && entry.level < HOME;
        out.push(entry);
        continue;
      }
      // Before the first rule that opens less closely; a yes not past what closes meanwhile.
      let at = out.findIndex((o) => o.says.action === 'ACCEPT' && o.level < entry.level);
      if (at < 0 || (entry.says.action === 'ACCEPT' && out.slice(at).some((o) => o.says.action === 'DROP'))) {
        at = out.length;
      }
      out.splice(at, 0, entry);
    }
    const last = out.findIndex((o) => o.all);
    if (last >= 0) out.length = last + 1; // no later rule is ever asked
    if (last >= 0 && out[last].says.action === 'DROP' && !out.some((o) => o.says.action === 'ACCEPT')) {
      return { rules: null, by: out[last].rule, asked: out };
    }
    // Rules that only let in say nothing the list has not said.
    const closes = out.some((o) => o.says.action === 'DROP');
    return { rules: closes ? out.map((o) => o.says) : [], by: null, asked: closes ? out : [] };
  };
}

const rulesFor = (stored, source, service, carriers) => judgeOf(stored, service, carriers)(source).rules;

/** Who may use a network. Each device is judged when somebody asks for it, because most devices only ask for themselves. */
class Clients {
  constructor(nodes, byId, judge) {
    Object.assign(this, { nodes, byId, judge, known: new Map() });
  }

  get(id) {
    if (!this.known.has(id)) this.known.set(id, this.byId.has(id) ? this.judge(this.byId.get(id)) : null);
    return this.known.get(id);
  }

  /** Whether a device gets in, at least to a part of the network. */
  has(id) {
    return Boolean(this.get(id)?.rules);
  }

  at(address) {
    const node = this.nodes.find((n) => n.address === address);
    return node ? this.get(node.id) : null;
  }

  all() {
    return this.nodes.filter((n) => this.has(n.id)).map((n) => [n.id, this.get(n.id)]);
  }
}

/**
 * The networks of an organisation as they are in force: who carries each now, and who may use it under which rules.
 *
 * No clock is read here: a grant counts until the sweep removes it, and the carrier is the stored one, because two
 * builds at one version of the netmap must be the same document. `everyHour`: see ServiceAccess.blocksOf. `hidden`
 * of a network is for `sight`; who carries and who may use it does not depend on it.
 */
async function planOf(organizationId, client = getPgPool(), rules = null, { everyHour = false, sight = NONE } = {}) {
  if (!isPostgres()) return [];
  const org = organizationId || 'org-default';
  const { rows: services } = await client.query(
    `SELECT s.*, n.lan_whole, n.lan_networks, n.node_capabilities, n.is_quarantined, o.search_domain, o.slug AS org_slug,
            ${hiddenNode('n', '$2')} AS hidden,
            ARRAY(SELECT c.node_id FROM service_carriers c WHERE c.service_id = s.id ORDER BY c.node_id)::text[] AS carriers
       FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
      WHERE s.organization_id = $1 AND s.lan_network IS NOT NULL ORDER BY s.mapped_network`,
    [org, sight]
  );
  if (services.length === 0) return [];
  const { rows: grants } = await client.query(
    `SELECT service_id, subject, user_id, node_id, ends_at
       FROM ${everyHour ? 'service_admissions_all' : 'service_admissions'} WHERE service_id = ANY($1) ORDER BY id`,
    [services.map((s) => s.id)]
  );
  // Without passes, also for a list that says "everyone": they reach single services only (ADR 0090).
  const { rows: nodes } = await client.query(
    `SELECT id, overlay_ipv4 AS address, is_quarantined, public_key,
            COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) AS compartment
       FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1 AND overlay_ipv4 IS NOT NULL AND pass_ends_at IS NULL
      ORDER BY id`,
    [org]
  );
  // A key that was taken back, as that of a suspended app, has no tunnel; nor should the document of the carrier name it.
  const { rows: keys } = await client.query('SELECT public_key_hex FROM revoked_keys WHERE expires_at > NOW()');
  const revoked = new Set(keys.map((k) => k.public_key_hex.toLowerCase()));
  for (const n of nodes) n.revoked = revoked.has(normalisePublicKeyHex(n.public_key));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const people = await require('./DevicePersonService').peopleOf(org, client);
  const connected = await require('./AclImpact').connectedCompartments();
  const stored = (rules || (await acl().listRules(org, client))).filter((r) => !r.service_id && !r.own);
  // The entrance for links has no part in it, on either side (ADR 0092).
  const entrance = (await require('./Links').given(org, client))?.id;
  return services.map((service) => {
    const given = grants.filter((g) => g.service_id === service.id);
    const waysOf = (node) =>
      given.filter(
        (g) =>
          g.subject === 'everyone' ||
          (g.subject === 'user' ? people.get(node.id)?.person_id === g.user_id : g.node_id === node.id)
      );
    const host = byId.get(service.node_id);
    const carriers = service.carriers.map((id) => byId.get(id)?.address).filter(Boolean);
    const open =
      !service.is_quarantined && Boolean(host) && host.id !== entrance && offers(service, service.lan_network);
    let said = null; // nothing is read for a home that nobody asks about
    const clients = new Clients(nodes, byId, (node) => {
      if (!open || node.id === service.node_id || node.id === entrance || node.is_quarantined || node.revoked)
        return null;
      const ways = waysOf(node);
      if (ways.length === 0) return null;
      if (!connected(host.compartment, node.compartment)) return null;
      said = said || judgeOf(stored, service, carriers);
      const { rules: list, asked, by } = said(node.address);
      if (!list) return { closedBy: by };
      return { address: node.address, rules: list, asked, until: lastEnd(ways.map((w) => w.ends_at)) };
    });
    const suffix = `${slugLabel(service.name)}.${effectiveSearchDomain(service.search_domain, service.org_slug)}`;
    return {
      id: service.id,
      name: service.name,
      hidden: service.hidden,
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

/** What a device may use, as its node or its gateway is told; with its end (`ends`) when that one knows it. */
const accessOf = (plan, nodeId, { ends = false } = {}) =>
  plan
    .filter((n) => n.clients.has(nodeId))
    .map((n) => ({
      mapped: n.mapped,
      ...(ends && n.clients.get(nodeId).until ? { until: n.clients.get(nodeId).until } : {}),
      ...(n.clients.get(nodeId).rules.length > 0 ? { rules: n.clients.get(nodeId).rules } : {}),
      ...(n.names.length > 0 ? { names: n.names } : {})
    }));

/** What a device carries, with everybody who may use it, and until when if it knows that. */
const carriedBy = (plan, nodeId, { ends = false } = {}) =>
  plan
    .filter((n) => n.open && n.carrier === nodeId)
    .map((n) => ({
      network: n.network,
      mapped: n.mapped,
      clients: n.clients.all().map(([id, { address, rules, until }]) => ({
        node_id: id,
        addresses: [address],
        ...(rules.length > 0 ? { rules } : {}),
        ...(ends && until ? { until } : {})
      }))
    }));

const POOL = split(`100.${POOL_FIRST_OCTET}.0.0/12`);
const inPool = (address) => net.isIPv4(address) && toInt(address) >= POOL.first && toInt(address) <= POOL.last;

/**
 * What becomes of a packet to or from an address of a home, for the simulator and the policy tests, or null when neither
 * end is one. The nodes ask the list of the home and what the rules say about it, never the rules between devices.
 */
async function simulate({ organizationId, source, destination, protocol, port, rules, sight, everyHour, client: db }) {
  if (!isPostgres() || (!inPool(source) && !inPool(destination))) return null;
  const answer = (verdict, reason, rule = null) => ({ verdict, reason, rule });
  if (inPool(source)) return answer('DROP', 'Nothing in a home network opens a connection to a device');
  const plan = await planOf(organizationId, db, rules, { everyHour, sight });
  const at = toInt(destination);
  const home = plan.find((n) => split(n.mapped).first <= at && at <= split(n.mapped).last);
  if (!home || home.hidden) return answer('DROP', 'This address stands for no home network');
  if (!home.open) return answer('DROP', `The device of ${home.name} does not open its network now`);
  if (protocol === 'ICMP') return answer('DROP', 'A home network is reached over TCP and UDP only');
  const client = home.clients.at(source);
  if (!client) return answer('DROP', `This device may not use ${home.name}`);
  if (client.closedBy) return answer('DROP', `A rule closes ${home.name} to this device`, client.closedBy);
  const first = client.asked.find(({ says }) => {
    const { first: low, last: high } = split(says.cidr);
    return (
      low <= at &&
      at <= high &&
      (protocol === 'ALL' || says.protocol === 'ALL' || says.protocol === protocol) &&
      says.port_start <= port &&
      port <= says.port_end
    );
  });
  if (first?.says.action === 'DROP') return answer('DROP', `A rule closes this part of ${home.name}`, first.rule);
  return answer('ACCEPT', `This device may use ${home.name}`, first?.rule);
}

/** Whether an address stands for something in a home network that whoever asks may know of. */
async function standsForHome(organizationId, address, sight) {
  if (!inPool(address)) return false;
  const at = toInt(address);
  return (await planOf(organizationId, undefined, null, { sight })).some(
    (n) => split(n.mapped).first <= at && at <= split(n.mapped).last && !n.hidden
  );
}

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
 *
 * Only a device the relays see at the same public address takes over: one that was carried to another house finds a
 * network with the same addresses there, and it is somebody else's.
 */
async function takeOver(now = Date.now()) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT s.id AS service_id, s.name, s.organization_id, s.node_id AS carrier, s.lan_network, c.node_id AS id,
            n.name AS node_name, n.last_heartbeat, n.is_quarantined, n.lan_whole, n.lan_networks, n.node_capabilities,
            same_home(n.endpoints, now_there.endpoints) AS same_home, now_there.name AS carrier_name
       FROM services s JOIN service_carriers c ON c.service_id = s.id JOIN nodes n ON n.id = c.node_id
       JOIN nodes now_there ON now_there.id = s.node_id
      WHERE EXISTS (SELECT 1 FROM service_carriers o WHERE o.service_id = s.id AND o.node_id <> s.node_id)
      ORDER BY s.id, c.created_at, c.node_id`
  );
  if (rows.length === 0) return [];
  const heard = await lastHeard(rows);
  const fit = (n) => !n.is_quarantined && offers(n, n.lan_network) && now - heard.get(n.id) < GONE_AFTER_MS;
  const wanted = [];
  for (const serviceId of new Set(rows.map((r) => r.service_id))) {
    const devices = rows.filter((r) => r.service_id === serviceId);
    const current = devices.find((d) => d.id === d.carrier);
    if (current && fit(current)) continue;
    // One that was taken off the network keeps it until another device can have it, wherever it is known to be.
    const next = devices.find((d) => d !== current && fit(d) && (current ? d.same_home : d.same_home !== false));
    if (next) wanted.push({ ...next, from: next.carrier_name });
  }
  if (wanted.length === 0) return [];
  return retryDeadlock(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const moved = [];
      for (const next of wanted) {
        // Only from where it was, and to a device that is still on it: somebody may have changed either meanwhile. The
        // row is locked first, because a statement that waits for it would look at the devices as they were before.
        await client.query('SELECT 1 FROM services WHERE id = $1 FOR UPDATE', [next.service_id]);
        const done = await client.query(
          `UPDATE services s SET node_id = $2 WHERE s.id = $1 AND s.node_id = $3
              AND EXISTS (SELECT 1 FROM service_carriers c WHERE c.service_id = s.id AND c.node_id = $2)`,
          [next.service_id, next.id, next.carrier]
        );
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
  standsForHome,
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
  simulate,
  judgeOf,
  accessOf,
  carriedBy,
  lastHeard,
  takeOver,
  within,
  GONE_AFTER_MS
};
