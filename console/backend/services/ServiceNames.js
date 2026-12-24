/**
 * A name in the mesh for every service (ADR 0062): `nerofs.casa.neronet` in place of an address. It is a column of the
 * service, so it comes, changes and goes with it, and the resolvers of the nodes learn it with their netmap.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { lockNames, labelsInUse } = require('../utils/deviceName');
const { slugLabel, isReservedLabel, labelWithSuffix, effectiveSearchDomain } = require('../utils/meshNames');

/** The node answers the names of services, each to those who may open its port. */
const CAPABILITY = 'service-names-v1';
const DEFAULT_ORG = 'org-default';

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
 */
async function namesFor(self, addresses, known) {
  if (!isPostgres() || self.is_quarantined) return [];
  const organizationId = self.organization_id || DEFAULT_ORG;
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.dns_label, s.protocol, s.port, s.node_id, n.overlay_ipv4 AS address
       FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.organization_id = $1 AND s.dns_label IS NOT NULL AND n.overlay_ipv4 IS NOT NULL AND NOT n.is_quarantined
      ORDER BY s.dns_label`,
    [organizationId]
  );
  if (rows.length === 0) return [];
  const open = new Set();
  for (const rule of await require('./AclEngine').listRules(organizationId)) {
    if (rule.service_id && rule.action === 'ACCEPT' && addresses.has(rule.source_cidr.split('/')[0])) {
      open.add(rule.service_id);
    }
  }
  return rows
    .filter((s) => addresses.has(s.address) || (open.has(s.id) && known.has(s.node_id)))
    .map((s) => ({
      name: fullName(s.dns_label, self),
      address: s.address,
      protocol: s.protocol,
      port: s.port
    }));
}

/**
 * The devices that would have to answer the names and do not know them yet: the gateways of the store apps, by name.
 * While there is one the pages go on showing the name of the device, which works everywhere.
 */
async function waitingFor(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT name FROM nodes
      WHERE COALESCE(organization_id, '${DEFAULT_ORG}') = $1 AND device_kind <> 'profile' AND NOT is_quarantined
        AND profile_gateway_endpoint IS NOT NULL
        AND NOT $2 = ANY(node_capabilities)
      ORDER BY name`,
    [organizationId, CAPABILITY]
  );
  return rows.map((r) => r.name);
}

module.exports = { CAPABILITY, parseLabel, choose, fullName, namesFor, waitingFor };
