/**
 * A name in the mesh for every service (ADR 0062): `nerofs.casa.neronet` in place of an address. It is a column of the
 * service, so it comes, changes and goes with it, and the resolvers of the nodes learn it with their netmap.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { lockNames, labelsInUse } = require('../utils/deviceName');
const DoorPages = require('./DoorPages');
const { slugLabel, isReservedLabel, labelWithSuffix, effectiveSearchDomain } = require('../utils/meshNames');

/** The node answers the names of services, each to those who may open its port. */
const CAPABILITY = 'service-names-v1';
/** The node knows services with an address of their own (ADR 0065). */
const ADDRESS_CAPABILITY = 'service-address-v1';
/** A phone behind the node can open a thing of the home network at the address it has there (ADR 0067). */
const HOME_CAPABILITY = 'service-home-address-v1';
const DEFAULT_ORG = 'org-default';
const HTTPS = 443;
const HTTP = 80;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** What somebody wrote, as a label: "Nero FS" is nero-fs. */
function parseLabel(value) {
  const label = typeof value === 'string' && value.length <= 64 ? slugLabel(value) : '';
  if (!label) throw refuse(400, 'invalid_dns_name', 'the name in the network needs a letter from a to z or a digit');
  if (isReservedLabel(label)) throw refuse(400, 'reserved_dns_name', `computers look for ${label} by themselves`);
  return label;
}

/**
 * The label for a service: the one asked for, or the first free one made from its name. Never one a device or another
 * service has, nor one a service gave up less than 30 days ago, unless this is the same program on the same device. The
 * names of the organisation stay locked until the caller's transaction ends.
 */
async function choose(client, organizationId, { name, wanted, exceptId = '', ...place }) {
  await lockNames(client, organizationId);
  const taken = await labelsInUse(client, organizationId, { exceptService: exceptId });
  const { rows: resting } = await client.query(
    `SELECT dns_label, node_id = $2 AND protocol = $3 AND port = $4 AS same
       FROM resting_service_names WHERE organization_id = $1 AND until > NOW()`,
    [organizationId, place.node_id, place.protocol, place.port]
  );
  const held = new Map(resting.map((r) => [r.dns_label, r.same]));
  for (const [label, same] of held) if (same) taken.delete(label);
  if (wanted) {
    if (held.get(wanted) === false) {
      throw refuse(409, 'dns_name_resting', `${wanted} was the name of another service until a short time ago`);
    }
    if (taken.has(wanted)) throw refuse(409, 'dns_name_in_use', `${wanted} is the name of something else`);
    return wanted;
  }
  const label = slugLabel(name) || 'service';
  for (let n = 1; ; n++) {
    const candidate = labelWithSuffix(label, n);
    if (!taken.has(candidate) && !isReservedLabel(candidate)) return candidate;
  }
}

/** The whole name, under the ending the organisation has now. */
const fullName = (label, { search_domain: domain, org_slug: slug }) =>
  label ? `${label}.${effectiveSearchDomain(domain, slug)}` : null;

/**
 * The names a node answers: of the services that it, or a device it serves, may open. `addresses` are theirs and `known`
 * the devices its document names, so nobody learns of a service in a sub-network that is closed to them. Who of the
 * served devices may learn which one is for the node to judge at each question, by the policy it holds.
 *
 * A node that knows no addresses of services answers a name with the device. Where the port is another one there, the
 * port a page tells to newer devices could be a different service of that device, and a password would go to it. No page
 * can tell which device a person sits at, so such a node is not given the name at all.
 */
async function namesFor(self, addresses, known) {
  if (!isPostgres() || self.is_quarantined) return [];
  const organizationId = self.organization_id || DEFAULT_ORG;
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.dns_label, s.protocol, s.port, s.node_id, n.overlay_ipv4 AS address,
            HOST(s.mesh_address) AS at, COALESCE(s.lan_port, s.port) AS at_port,
            $2 = ANY(n.node_capabilities) AS device_knows, s.page, s.mesh_address, n.node_capabilities AS device_capabilities,
            s.lan_host, s.home_address, n.lan_networks AS device_networks, o.door_node_id, o.search_domain, o.slug AS org_slug
       FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
      WHERE s.organization_id = $1 AND s.dns_label IS NOT NULL AND n.overlay_ipv4 IS NOT NULL AND NOT n.is_quarantined
      ORDER BY s.dns_label`,
    [organizationId, ADDRESS_CAPABILITY]
  );
  if (rows.length === 0) return [];
  const open = new Set();
  for (const rule of await require('./AclEngine').listRules(organizationId)) {
    if (rule.service_id && rule.action === 'ACCEPT' && addresses.has(rule.source_cidr.split('/')[0])) {
      open.add(rule.service_id);
    }
  }
  // Both ends have to know what the address stands for: whoever sends there, and the device with the program.
  const knows = (self.node_capabilities || []).includes(ADDRESS_CAPABILITY);
  const knowsHome = (self.node_capabilities || []).includes(HOME_CAPABILITY);
  return rows
    .filter((s) => addresses.has(s.address) || (open.has(s.id) && known.has(s.node_id)))
    .map((s) => {
      const isPage = DoorPages.isOpen(s, s);
      return { ...s, isPage, atPort: isPage ? HTTPS : s.at_port, hasAddress: s.device_knows && s.at !== null };
    })
    .filter((s) => knows || !s.hasAddress || s.atPort === s.port)
    .map((s) => ({
      name: fullName(s.dns_label, self),
      address: s.address,
      protocol: s.protocol,
      port: s.port,
      ...(knows && s.hasAddress ? { at: s.at, at_port: s.atPort, ...(s.isPage ? { page: s.id } : {}) } : {}),
      ...(knowsHome && s.hasAddress && s.home_address ? { home: `${s.lan_host}:${s.at_port}` } : {})
    }));
}

/**
 * The devices that would have to answer the names and do not know them yet: the gateways of the store apps, by name.
 * While there is one the pages go on showing the name of the device, which works everywhere. The same for another
 * capability that the gateways need.
 */
async function waitingFor(organizationId, capability = CAPABILITY) {
  const { rows } = await getPgPool().query(
    `SELECT name FROM nodes
      WHERE COALESCE(organization_id, '${DEFAULT_ORG}') = $1 AND device_kind <> 'profile' AND NOT is_quarantined
        AND profile_gateway_endpoint IS NOT NULL
        AND NOT $2 = ANY(node_capabilities)
      ORDER BY name`,
    [organizationId, capability]
  );
  return rows.map((r) => r.name);
}

/**
 * Whether all the devices that answer the names for some others know addresses of services. A device answers for itself,
 * and for a store app its gateway does.
 */
async function allKnow(organizationId, own) {
  const { gateways, servingGatewaySql } = require('./ProfileGatewayService');
  const { rows } = own.length
    ? await getPgPool().query(
        `SELECT a.node_capabilities FROM nodes d JOIN nodes a
             ON a.id = CASE WHEN d.device_kind = 'profile' THEN ${servingGatewaySql('d')} ELSE d.id END
          WHERE COALESCE(d.organization_id, '${DEFAULT_ORG}') = $1 AND d.id = ANY($2) AND NOT d.is_quarantined`,
        [organizationId, own]
      )
    : { rows: (await gateways(organizationId)).filter((g) => !g.is_quarantined) };
  return rows.every((r) => (r.node_capabilities || []).includes(ADDRESS_CAPABILITY));
}

/**
 * How one person opens each service by its name: the port, and the kind. The port is that of the thing at home where the
 * service has an address of its own, or the one its device opens for it, and a page of the door is an https page whatever
 * its program speaks. `device_capabilities` and `device_networks` are those of the device with the program, `own` are the
 * devices of the person; with none known, those of the gateways count.
 *
 * Where the name leads is for the node to say that answers the device of the person. If some of those know addresses of
 * services and some do not, or none does, the name is not known to all of them (namesFor): then `direct` says to go by the
 * name of the device, which means the same to all.
 */
async function openedAs(organizationId, own) {
  const known = await allKnow(organizationId, own);
  return (service) => {
    const { kind, port } = service;
    const plain = { kind, port };
    if (!service.mesh_address || !(service.device_capabilities || []).includes(ADDRESS_CAPABILITY)) return plain;
    const there = DoorPages.isOpen(service, service)
      ? { kind: 'web_secure', port: HTTPS }
      : { kind, port: service.lan_port ?? port };
    if (known || (there.kind === kind && there.port === port)) return there;
    return { ...plain, direct: true };
  };
}

/** The device and the port behind the address of a service, or null for any other address. */
async function deviceBehind(address, organizationId, seesHidden, client) {
  if (!isPostgres() || !/^100[.]127([.][0-9]{1,3}){2}$/.test(String(address))) return null;
  const { rows } = await (client || getPgPool()).query(
    `SELECT s.name, s.protocol, s.port, COALESCE(s.lan_port, s.port) AS at_port, n.overlay_ipv4 AS address,
            s.node_id, s.page, s.mesh_address, n.node_capabilities AS device_capabilities, o.door_node_id, o.search_domain,
            o.slug AS org_slug, s.lan_host, n.lan_networks AS device_networks
       FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
      WHERE HOST(s.mesh_address) = $1 AND s.organization_id = $2 AND n.overlay_ipv4 IS NOT NULL
        AND ($3 OR NOT EXISTS (SELECT 1 FROM compartments h WHERE h.is_hidden
              AND h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))`,
    [address, organizationId || DEFAULT_ORG, seesHidden]
  );
  if (!rows[0]) return null;
  const { name, protocol, port, at_port: atPort, address: device } = rows[0];
  // At the address of a page the door is at the port of http too, and sends the visitor on.
  return {
    name,
    protocol,
    port,
    at_ports: DoorPages.isOpen(rows[0], rows[0]) ? [HTTPS, HTTP] : [atPort],
    address: device
  };
}

module.exports = {
  CAPABILITY,
  ADDRESS_CAPABILITY,
  HOME_CAPABILITY,
  parseLabel,
  choose,
  fullName,
  namesFor,
  waitingFor,
  openedAs,
  deviceBehind
};
