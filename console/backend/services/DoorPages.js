/**
 * Web pages over https (ADR 0064): one device of the organisation has a door, chosen by an administrator, and opens the
 * pages of its services and of the things in its home network under their names.
 *
 * The door serves what is written here and nothing a request says. A program that speaks https itself is known by its
 * public key: the first one is accepted by an administrator who saw it, and so is every other after it.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { hasPlaceFor } = require('./HomeNetwork');
const { isPublicEnding, effectiveSearchDomain } = require('../utils/meshNames');

/** What a device with a door reports at registration. */
const CAPABILITY = 'https-door-v1';
const DEFAULT_ORG = 'org-default';
const STATES = ['answers', 'no_answer', 'other_key', 'refused', 'no_certificate', 'door_closed', 'unsigned'];
const KINDS = ['web', 'web_secure'];
const MAX_PAGES = 256; // the device reports on no more
/** They give files by who asks, and behind a door everybody asks from the same address. */
const NEVER_PORTS = [111, 139, 445, 2049];
/** The most keys of one page: the one in use, and the next. */
const MAX_KEYS = 2;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * Whether a row of services is a page that the door opens now. It carries door_node_id, and of the device its capabilities
 * and the networks it offers: a thing at home closes with the offer. The device looks at that again by itself.
 */
const isOpen = (service, organization) =>
  Boolean(service.page) &&
  Boolean(service.mesh_address) &&
  service.door_node_id === service.node_id &&
  (service.device_capabilities || []).includes(CAPABILITY) &&
  (!service.lan_host || (service.device_networks || []).some((network) => hasPlaceFor(network, service.lan_host))) &&
  isPublicEnding(effectiveSearchDomain(organization.search_domain, organization.org_slug));

/** Refuses a page that no door would open. The caller holds the row of the device. */
async function requireDoor(client, organizationId, service) {
  if (
    !KINDS.includes(service.kind) ||
    service.protocol !== 'TCP' ||
    NEVER_PORTS.includes(service.lan_port ?? service.port)
  ) {
    throw refuse(400, 'not_a_page', 'only a web page is opened over https');
  }
  const { rows } = await client.query(
    'SELECT door_node_id, search_domain, slug AS org_slug FROM organizations WHERE id = $1',
    [organizationId]
  );
  if (!rows[0]?.door_node_id) throw refuse(409, 'no_door', 'no device opens pages over https yet');
  if (rows[0].door_node_id !== service.node_id) {
    throw refuse(409, 'door_elsewhere', 'the device that opens pages over https is another one');
  }
  if (!isPublicEnding(effectiveSearchDomain(rows[0].search_domain, rows[0].org_slug))) {
    throw refuse(409, 'private_ending', 'browsers trust only names under a public domain');
  }
}

/** What the door of a device serves, each with the address `at` that its name leads to. */
async function pagesOf(node) {
  if (!isPostgres() || node.is_quarantined || !(node.node_capabilities || []).includes(CAPABILITY)) return [];
  const { fullName } = require('./ServiceNames');
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.dns_label, s.kind, s.port, s.lan_host, s.lan_port, s.page_keys, s.other_origins, s.page, s.mesh_address,
            HOST(s.mesh_address) AS at,
            s.node_id, o.door_node_id, o.search_domain, o.slug AS org_slug
       FROM services s JOIN organizations o ON o.id = s.organization_id
      WHERE s.node_id = $1 AND s.page ORDER BY s.created_at, s.id LIMIT ${MAX_PAGES}`,
    [node.id]
  );
  return rows
    .filter((s) => isOpen({ ...s, device_capabilities: node.node_capabilities, device_networks: node.lan_networks }, s))
    .map((s) => ({
      id: s.id,
      name: fullName(s.dns_label, s),
      at: s.at,
      scheme: s.kind === 'web_secure' ? 'https' : 'http',
      address: s.lan_host ? `${s.lan_host}:${s.lan_port}` : `127.0.0.1:${s.port}`,
      ...(s.kind === 'web_secure' && s.page_keys.length > 0 ? { keys: s.page_keys } : {}),
      ...(s.other_origins ? { other_origins: true } : {})
    }));
}

/** The same for the network map of the device, whose list of names has the addresses already. */
const pagesFor = async (node) => (await pagesOf(node)).map(({ at, ...page }) => page);

/** Keeps what a door says of its pages. Believed only about those of its device. */
async function record(nodeId, said) {
  const known = said.filter((s) => STATES.includes(s.state));
  if (known.length === 0) return;
  await getPgPool().query(
    `UPDATE services s SET page_state = said.state, page_seen_key = NULLIF(said.key, '')
       FROM unnest($2::text[], $3::text[], $4::text[]) AS said(id, state, key)
      WHERE s.node_id = $1 AND s.page AND s.id = said.id
        AND (s.page_state IS DISTINCT FROM said.state OR s.page_seen_key IS DISTINCT FROM NULLIF(said.key, ''))`,
    [nodeId, known.map((s) => s.id), known.map((s) => s.state), known.map((s) => s.key || '')]
  );
}

/** The device with the door, those that could be it, and whether the names can have a certificate. */
async function doorOf(organizationId, { seesHidden }) {
  const { rows } = await getPgPool().query(
    `SELECT o.door_node_id, o.search_domain, o.slug AS org_slug, n.id, n.name, n.node_capabilities
       FROM organizations o LEFT JOIN nodes n
         ON COALESCE(n.organization_id, '${DEFAULT_ORG}') = o.id AND n.device_kind <> 'profile' AND NOT n.is_quarantined
        AND ($2 = ANY(n.node_capabilities) OR n.id = o.door_node_id)
        AND ($3 OR NOT EXISTS (SELECT 1 FROM compartments h WHERE h.is_hidden
              AND h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))
      WHERE o.id = $1 ORDER BY LOWER(n.name), n.id`,
    [organizationId, CAPABILITY, seesHidden]
  );
  const ending = effectiveSearchDomain(rows[0]?.search_domain, rows[0]?.org_slug);
  const devices = rows.filter((r) => r.id);
  const chosen = devices.find((r) => r.id === r.door_node_id);
  // Whose device it is: whoever has the door reads all that goes through it.
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const users = await getPgPool().query('SELECT id, username FROM users WHERE id = ANY($1)', [
    devices.map((r) => people.get(r.id)?.person_id).filter(Boolean)
  ]);
  const ownerOf = (id) => users.rows.find((u) => u.id === people.get(id)?.person_id)?.username;
  return {
    node_id: chosen?.id || null,
    name: chosen?.name || null,
    // A device that the asker may not know of has it.
    hidden: Boolean(rows[0]?.door_node_id) && !chosen,
    ready: Boolean(chosen?.node_capabilities.includes(CAPABILITY)),
    ending,
    ending_public: isPublicEnding(ending),
    devices: devices
      .filter((r) => r.node_capabilities.includes(CAPABILITY))
      .map(({ id, name }) => ({ id, name, owner: ownerOf(id) }))
  };
}

/** Another device gets the door, or none. Pages of services on other devices close, and open again with the door. */
async function chooseDoor(organizationId, nodeId, { seesHidden }) {
  if (nodeId !== null) {
    const { devices } = await doorOf(organizationId, { seesHidden });
    if (!devices.some((d) => d.id === nodeId)) {
      throw refuse(409, 'not_a_door', 'this device does not run the program that opens pages over https');
    }
    const { rowCount } = await getPgPool().query(
      'SELECT 1 FROM organizations WHERE id = $1 AND entrance_node_id = $2',
      [organizationId, nodeId]
    );
    if (rowCount > 0) throw refuse(409, 'same_machine', 'this device takes visitors from the Internet (ADR 0092)');
  }
  const { rows } = await getPgPool().query(
    `UPDATE organizations o SET door_node_id = $2::text,
            door_since = CASE WHEN o.door_node_id IS DISTINCT FROM $2::text THEN NOW() ELSE o.door_since END
       FROM organizations was WHERE o.id = $1 AND was.id = o.id
     RETURNING was.door_node_id AS before`,
    [organizationId, nodeId]
  );
  // While the door was closed nothing had to be renewed: what failed before that is no news now.
  if (nodeId !== null && rows[0]?.before === null) {
    await getPgPool().query('UPDATE door_certificates SET failing_since = NULL WHERE organization_id = $1', [
      organizationId
    ]);
  }
  await require('./AclEngine').bumpNetmap();
  return rows[0]?.before ?? null;
}

/** The keys as they are kept, or a refusal. People paste them with colons, in capitals. */
function parseKeys(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_KEYS) {
    throw refuse(400, 'invalid_key', `keys must be 1 to ${MAX_KEYS} fingerprints`);
  }
  const keys = value.map((k) =>
    typeof k === 'string' && k.length <= 200 ? k.replace(/[\s:]/g, '').toLowerCase() : ''
  );
  if (!keys.every((k) => /^[0-9a-f]{64}$/.test(k))) {
    throw refuse(400, 'invalid_key', 'a fingerprint is 64 hexadecimal digits');
  }
  return [...new Set(keys)];
}

module.exports = { CAPABILITY, isOpen, requireDoor, pagesOf, pagesFor, record, doorOf, chooseDoor, parseKeys };
