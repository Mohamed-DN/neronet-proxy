/**
 * Links (ADR 0092): whoever has one opens one page of the door (ADR 0064) in any browser, until a time. Such a visitor comes in at
 * the entrance, a device on the Internet that an administrator chose and that passes bytes on; the door at home judges.
 *
 * As a device the entrance reaches nothing and nothing reaches it, but for the pages that have a running link. The rules
 * (ServiceAccess.blocksOf, AclEngine.listRules) and the network map read the same answer, given().
 */
const net = require('net');
const dns = require('dns').promises;
const config = require('../config/env');
const { getPgPool, isPostgres } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { administers } = require('../middleware/rbac');
const { endOf } = require('../utils/ends');
const { manualReason } = require('../utils/quarantine');
const { effectiveSearchDomain, isPublicEnding } = require('../utils/meshNames');
const DoorPages = require('./DoorPages');

/** The device has the program that takes visitors from the Internet. */
const ENTRANCE_CAPABILITY = 'web-entrance-v1';
/** The door of the device asks everybody from an entrance for a link. */
const DOOR_CAPABILITY = 'door-links-v1';
const DEFAULT_ORG = 'org-default';
const HTTPS = 443;
const MIN_MINUTES = 15;
const MAX_MINUTES = 30 * 24 * 60;
const MAX_LINKS = 20;
const MAX_FOR_A_SERVICE = 5;
const LOOKUP_MS = 2000;
const REMEMBERED_MS = 5 * 60_000;

/**
 * What manages machines, the home, the network, files or accounts, by the name people give it and by a port that is its own. It
 * catches mistakes and nobody who hides one: of every other page we do not know, and say so.
 */
const MANAGERS = new RegExp(
  [
    'proxmox|portainer|cockpit|webmin|virtualmin|unraid|truenas|freenas|openmediavault|synology|diskstation|qnap|casaos|\\bumbrel\\b',
    'esxi|vcenter|vsphere|rancher|kubernetes|k3s|argo.?cd|dockge|dozzle|komodo|yacht|coolify|dokploy|caprover|\\b(idrac|ipmi|ilo)\\b',
    'code.?server|\\bvs.?code|webtop|\\b(ttyd|wetty)\\b|guacamole|rustdesk|meshcentral|semaphore|jenkins',
    'openwrt|opnsense|pfsense|\\bunifi\\b|omada|mikrotik|adguard|pi.?hole|technitium|headscale|netbird|tailscale|wg.?easy|wireguard',
    'nginx.?proxy|proxy.?manager|\\bnpm\\b|traefik|\\bcaddy\\b|haproxy|zoraxy|pangolin',
    'authentik|authelia|keycloak|zitadel|kanidm|\\bl?ldap\\b|casdoor|pocket.?id|vaultwarden|bitwarden|passbolt|infisical',
    'home.?assistant|\\bhass\\b|openhab|homebridge|iobroker|domoticz|node.?red',
    'phpmyadmin|pgadmin|\\badminer\\b|nero.?(net|id|fs)'
  ].join('|'),
  'i'
);
const MANAGER_PORTS = [81, 8006, 8007, 8123, 9443, 10000];

const refuse = (status, code, message, more = {}) => Object.assign(new Error(message), { status, code, ...more });
const access = () => require('./ServiceAccess');
const { shown } = require('../utils/products');

/** Of an organisation: its door, its entrance, and what decides whether links are given out at all. */
const STATE = `
  SELECT o.id AS organization_id, o.door_node_id, o.entrance_node_id, o.search_domain, o.slug AS org_slug,
         d.id AS door_id, d.is_quarantined AS door_blocked, d.node_capabilities AS door_capabilities,
         d.lan_networks AS door_networks,
         e.id AS entrance_id, e.name AS entrance_name, e.is_quarantined AS entrance_blocked, e.created_at AS entrance_created_at,
         e.node_capabilities AS entrance_capabilities, e.profile_gateway_endpoint AS entrance_gateway,
         e.overlay_ipv4 AS address, e.overlay_ipv6 AS address6, e.endpoints, e.last_heartbeat,
         same_public_address(e.endpoints, d.endpoints) AS same_as_door,
         c.chain IS NOT NULL AS has_chain, c.name AS certificate_name, c.only_ours_for, c.caa_too_old, c.other_records,
         c.accepted_records,
         c.organization_id IS NOT NULL AS gets_certificates
    FROM organizations o
    LEFT JOIN nodes d ON d.id = o.door_node_id AND COALESCE(d.organization_id, '${DEFAULT_ORG}') = o.id
    LEFT JOIN nodes e ON e.id = o.entrance_node_id AND COALESCE(e.organization_id, '${DEFAULT_ORG}') = o.id
    LEFT JOIN door_certificates c ON c.organization_id = o.id
   WHERE o.id = $1`;

const stateOf = async (organizationId, client = getPgPool()) =>
  (await client.query(STATE, [organizationId])).rows[0] || null;

const has = (capabilities, one) => (capabilities || []).includes(one);
const some = (list) => (list || []).length > 0;

/**
 * Why no link is given out, or null. By stored values alone: the network map depends on it.
 *
 * Whoever may get a certificate for the names could read at the entrance what passes there. So the CAA record that lets one
 * account order, and only with a proof in the DNS, has to be alone (ADR 0066). A certificate that somebody got without this
 * server says nothing about that record.
 */
async function reasonOf(state, client = getPgPool()) {
  if (await require('./SignedDeviceList').inUse(state.organization_id, client)) return 'signed_list';
  const ending = effectiveSearchDomain(state.search_domain, state.org_slug);
  if (
    !state.door_id ||
    state.door_blocked ||
    !has(state.door_capabilities, DoorPages.CAPABILITY) ||
    !isPublicEnding(ending)
  ) {
    return 'no_door';
  }
  // A gateway sends the packets of other devices too: it cannot be a device that reaches nothing.
  if (!state.entrance_id || state.entrance_blocked || !state.address || state.entrance_gateway) return 'no_entrance';
  if (state.entrance_id === state.door_id || state.same_as_door === true) return 'same_machine';
  if (!has(state.door_capabilities, DOOR_CAPABILITY) || !has(state.entrance_capabilities, ENTRANCE_CAPABILITY)) {
    return 'old_program';
  }
  if (!state.gets_certificates || !state.has_chain || state.certificate_name !== `*.${ending}`) return 'no_certificate';
  const foreign = some(state.other_records) || some(state.accepted_records);
  if (foreign || state.only_ours_for !== state.certificate_name) return 'foreign_certificates';
  if (state.caa_too_old) return 'records_unread';
  return null;
}

const LINKS = `
  SELECT l.id, l.service_id, l.secret_sha256, l.ends_at, s.name AS service, s.dns_label, s.page, s.mesh_address,
         HOST(s.mesh_address) AS at, s.node_id, s.lan_host
    FROM service_links l JOIN services s ON s.id = l.service_id
   WHERE l.organization_id = $1 ORDER BY l.id`;

/**
 * What the entrance lets through now, or null without one: `address`, `address6` and `id` are the device's, `links` those of
 * pages that the door opens. No clock is read, as in ServiceAccess.blocksOf: a link counts until endExpired takes it away,
 * and the door holds to its end by itself.
 */
async function given(organizationId, client = getPgPool()) {
  if (!isPostgres()) return null;
  const org = organizationId || DEFAULT_ORG;
  const { rowCount } = await client.query(
    'SELECT 1 FROM organizations WHERE id = $1 AND entrance_node_id IS NOT NULL',
    [org]
  );
  if (rowCount === 0) return null;
  const state = await stateOf(org, client);
  if (!state.entrance_id) return null;
  const entrance = { id: state.entrance_id, address: state.address, address6: state.address6, state, links: [] };
  const { rows } = await client.query(LINKS, [org]);
  if (rows.length === 0 || (await reasonOf(state, client))) return entrance;
  const { fullName } = require('./ServiceNames');
  const device = {
    door_node_id: state.door_node_id,
    device_capabilities: state.door_capabilities,
    device_networks: state.door_networks
  };
  entrance.links = rows
    .filter((s) => DoorPages.isOpen({ ...s, ...device }, state))
    .map((s) => ({ ...s, name: fullName(s.dns_label, state) }));
  return entrance;
}

/** The two rules that close the entrance, for as long as it is chosen (AclEngine.listRules). */
async function rulesOf(organizationId, client = getPgPool()) {
  const entrance = await given(organizationId, client);
  if (!entrance?.address) return [];
  return require('./Passes').shut(
    { id: entrance.id, address: entrance.address, created_at: entrance.state.entrance_created_at },
    organizationId,
    'One of the two is the entrance for links, which passes visitors on to pages with a link and does nothing else'
  );
}

/** For the network map: what the entrance passes on, and whom the door asks for a link. */
async function forNode(node) {
  if (!isPostgres() || node.device_kind === 'profile' || node.is_quarantined) return {};
  const entrance = await given(node.organization_id);
  if (!entrance) return {};
  const { links, state } = entrance;
  if (node.id === entrance.id) {
    // By name, once each, as the bytes of a string and not as a language sorts.
    const pages = [...new Map(links.map((l) => [l.name, l.at]))].sort(([a], [b]) => (a < b ? -1 : 1));
    return pages.length > 0 ? { entrance_pages: pages.map(([name, address]) => ({ name, address, port: HTTPS })) } : {};
  }
  if (node.id !== state.door_node_id || !has(node.node_capabilities, DOOR_CAPABILITY)) return {};
  return {
    // Also without a link: from there nobody is an ordinary visitor.
    door_entrances: [entrance.address, entrance.address6].filter(Boolean).map(String),
    ...(links.length > 0 && {
      door_links: links.map(({ id, service_id, name, secret_sha256, ends_at }) => ({
        id,
        service_id,
        name,
        secret_sha256,
        ends_at: endOf(ends_at)
      }))
    })
  };
}

// --- Whether the console's own machine is the entrance ----------------------------------------------------------------

const hostOf = (address) => {
  try {
    return new URL(/^[a-z]+:\/\//i.test(address) ? address : `udp://${address}`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
};

/** The names and addresses this server is reached at, as far as its settings say. */
const ownHosts = () =>
  [
    ...new Set(
      [config.SERVER_ENDPOINT, config.CONTROL_PLANE_URL, ...(config.CORS_ORIGINS || [])].filter(Boolean).map(hostOf)
    )
  ]
    .map((host) => host.toLowerCase())
    .filter((host) => host && host !== 'localhost');

const looked = new Map();
async function addressesOf(host) {
  if (net.isIP(host)) return [host];
  const known = looked.get(host);
  if (known && Date.now() - known.at < REMEMBERED_MS && Date.now() >= known.at) return known.addresses;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve([]), LOOKUP_MS);
  });
  const found = await Promise.race([dns.lookup(host, { all: true }).catch(() => []), late]);
  clearTimeout(timer);
  const addresses = found.map((a) => a.address);
  if (addresses.length > 0) looked.set(host, { at: Date.now(), addresses });
  return addresses;
}

/**
 * Whether a device is seen at an address of this server: true, false when none of those that can be compared is its own, or
 * null when there is nothing to compare. Behind a proxy of somebody else false is no proof, since the name leads there.
 */
async function sameAsConsole(endpoints) {
  const addresses = (await Promise.all(ownHosts().map(addressesOf))).flat();
  const { rows } = await getPgPool().query('SELECT same_public_address($1::jsonb, $2::jsonb) AS same', [
    JSON.stringify(endpoints || []),
    JSON.stringify(addresses.map((ip_address) => ({ ip_address })))
  ]);
  return rows[0].same;
}

/** The address for the DNS: where the relays see the device, or a public one of its own. Over IPv4, which every guest has. */
function publicAddress(endpoints) {
  const { isPublic } = require('./DoorCertificates');
  const list = (endpoints || []).filter((e) => net.isIPv4(e.ip_address) && isPublic(e.ip_address));
  return (list.find((e) => e.is_stun_discovered) || list[0])?.ip_address ?? null;
}

// --- What may have a link ---------------------------------------------------------------------------------------------

/** Every name that this server or the sign-in of the organisation answers at, and the services that hold file spaces. */
async function neverShared(organizationId, client) {
  const { rows } = await client.query(
    `SELECT ARRAY(SELECT issuer_url FROM organization_oidc_configs WHERE organization_id = $1 OR strict)::text[] AS issuers,
            ARRAY(SELECT service_id FROM space_providers WHERE service_id IS NOT NULL)::text[] AS files`,
    [organizationId]
  );
  return {
    issuers: rows[0].issuers.map(hostOf),
    files: rows[0].files,
    own: [...ownHosts(), ...(await Promise.all(ownHosts().map(addressesOf))).flat()]
  };
}

/**
 * Why this page never has a link, or null. `state` has the ending of the names. Our own console at another address of its
 * machine is not seen here: the door sees it by its answers (pkg/door, ownConsole).
 */
function whyNot(service, state, { issuers, files, own }) {
  const name = require('./ServiceNames').fullName(service.dns_label, state);
  const at = [name, service.lan_host].filter(Boolean);
  if (files.includes(service.id) || /^files_/.test(service.kind)) return 'files';
  if (!['web', 'web_secure'].includes(service.kind)) return 'kind';
  if (at.some((one) => own.includes(one))) return 'console';
  if (at.some((one) => issuers.includes(one))) return 'sign_in';
  const port = service.lan_port ?? service.port;
  const said = [service.name, service.description, service.dns_label].join('\n');
  return MANAGERS.test(said) || MANAGER_PORTS.includes(port) ? 'manages' : null;
}

// --- For administrators -----------------------------------------------------------------------------------------------

/** A session that may still do this now, asked inside the transaction. It locks the organisation, so two never count at once. */
async function authorize(client, { user, organizationIdAtIssue }) {
  const actor = await require('./EnrollmentService').authorizeConsole(client, user, organizationIdAtIssue);
  if (!administers(actor)) throw refuse(403, 'administrators_only', 'administrators only');
  return actor;
}

/** The devices that could be the entrance, without the door and what stands beside it. */
async function candidates(organizationId, seesHidden) {
  const { rows } = await getPgPool().query(
    `SELECT n.id AS node_id, n.name, n.endpoints
       FROM organizations o JOIN nodes n ON COALESCE(n.organization_id, '${DEFAULT_ORG}') = o.id
       LEFT JOIN nodes d ON d.id = o.door_node_id
      WHERE o.id = $1 AND $2 = ANY(n.node_capabilities) AND n.device_kind <> 'profile' AND NOT n.is_quarantined
        AND n.profile_gateway_endpoint IS NULL AND n.overlay_ipv4 IS NOT NULL
        AND n.id IS DISTINCT FROM o.door_node_id AND same_public_address(n.endpoints, d.endpoints) IS NOT TRUE
        AND ($3 OR NOT EXISTS (SELECT 1 FROM compartments h WHERE h.is_hidden
              AND h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))
      ORDER BY LOWER(n.name), n.id`,
    [organizationId, ENTRANCE_CAPABILITY, seesHidden]
  );
  return rows;
}

/** What may be seen of the entrance. A device the caller may not know of is only said to be there. */
async function shownEntrance(state, seesHidden) {
  if (!state.entrance_id) return null;
  const { rowCount: hidden } = await getPgPool().query(
    `SELECT 1 FROM nodes n JOIN compartments h ON h.is_hidden
        AND h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}')) WHERE n.id = $1`,
    [state.entrance_id]
  );
  if (hidden > 0 && !seesHidden) return { node_id: null, name: null, online: null, hidden: true };
  const { lastHeard, GONE_AFTER_MS } = require('./WholeNetwork');
  const heard = await lastHeard([{ id: state.entrance_id, last_heartbeat: state.last_heartbeat }]);
  return {
    node_id: state.entrance_id,
    name: state.entrance_name,
    online: !state.entrance_blocked && Date.now() - heard.get(state.entrance_id) < GONE_AFTER_MS,
    same_as_door: state.same_as_door,
    same_as_console: await sameAsConsole(state.endpoints)
  };
}

/** Whether a visitor gets through now: links are given out, and no rule and no wall between groups of devices is in the way. */
async function opensNow(organizationId, client = getPgPool()) {
  const entrance = await given(organizationId, client);
  if (!entrance || entrance.links.length === 0) return () => false;
  const { rows } = await client.query(
    `SELECT s.id, s.port, n.overlay_ipv4 AS address FROM services s JOIN nodes n ON n.id = s.node_id WHERE s.id = ANY($1)`,
    [[...new Set(entrance.links.map((l) => l.service_id))]]
  );
  const AclEngine = require('./AclEngine');
  const rules = await AclEngine.listRules(organizationId, client);
  const open = new Set();
  for (const service of rows) {
    const { verdict } = await AclEngine.simulatePacket({
      source_ip: entrance.address,
      destination_ip: service.address,
      protocol: 'TCP',
      port: service.port,
      organizationId,
      accessTier: 'root',
      rules,
      client
    });
    if (verdict === 'ACCEPT') open.add(service.id);
  }
  return (serviceId) => open.has(serviceId);
}

/** The running links, or the one with this id. Never the hash: nobody needs it who made the link. */
async function read(organizationId, state, { seesHidden, id = null }) {
  const { rows } = await getPgPool().query(
    `SELECT l.id, l.ends_at, l.created_at, l.last_used_at, s.id AS service_id, s.name AS service, s.dns_label,
            u.id AS maker_id, u.username AS maker
       FROM service_links l JOIN services s ON s.id = l.service_id LEFT JOIN users u ON u.id = l.created_by
      WHERE l.organization_id = $1 AND l.ends_at > NOW() AND ($2::text IS NULL OR l.id = $2)
      ORDER BY l.ends_at, l.id`,
    [organizationId, id]
  );
  if (rows.length === 0) return [];
  const visible = await access().visibleOf(organizationId, seesHidden);
  const isOpen = await opensNow(organizationId);
  const { fullName } = require('./ServiceNames');
  return rows
    .filter((l) => visible.has(l.service_id))
    .map((l) => ({
      id: l.id,
      service: { id: l.service_id, name: l.service },
      name: fullName(l.dns_label, state),
      ends_at: l.ends_at,
      created_by: l.maker_id ? { id: l.maker_id, name: l.maker } : null,
      created_at: l.created_at,
      last_used_at: l.last_used_at,
      open: isOpen(l.service_id),
      // Whoever shares a page has to look at it: we do not know what it does.
      managing: 'unknown'
    }));
}

async function list(organizationId, actor) {
  const state = await stateOf(organizationId);
  const entrance = await shownEntrance(state, actor.seesHidden);
  const reason = (await reasonOf(state)) || (entrance?.same_as_console ? 'same_machine' : null);
  return {
    entrance,
    can_be_entrance: (await candidates(organizationId, actor.seesHidden)).map(({ node_id, name }) => ({
      node_id,
      name
    })),
    links: await read(organizationId, state, actor),
    can_make: !reason,
    ...(reason && { reason })
  };
}

/**
 * Another device takes the visitors, or none. The links that ran end with it (migration 152). The one before is blocked in the
 * same step, until an administrator unblocks it: it stood open to the Internet, and as an ordinary device it would reach what
 * the rules let every device reach.
 */
async function chooseEntrance(organizationId, nodeId, actor) {
  if (nodeId !== null) {
    const state = await stateOf(organizationId);
    const { rows } = await getPgPool().query(
      `SELECT n.endpoints, same_public_address(n.endpoints, d.endpoints) AS same_as_door
         FROM nodes n LEFT JOIN nodes d ON d.id = $3 WHERE n.id = $1 AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2`,
      [nodeId, organizationId, state.door_node_id]
    );
    const beside = rows.length > 0 && (nodeId === state.door_node_id || rows[0].same_as_door === true);
    const found = (await candidates(organizationId, actor.seesHidden)).find((n) => n.node_id === nodeId);
    const known = found || (beside && (await isVisible(nodeId, actor.seesHidden)));
    if (!known) throw refuse(409, 'not_an_entrance', 'this device does not run the program that takes visitors');
    if (beside || (await sameAsConsole(rows[0].endpoints))) {
      throw refuse(409, 'same_machine', 'the entrance has to be another machine than the door and than this server');
    }
  }
  const before = await access().change(organizationId, async (client) => {
    await authorize(client, actor);
    const { rows } = await client.query(
      `UPDATE organizations o SET entrance_node_id = $2::text FROM organizations was
        WHERE o.id = $1 AND was.id = o.id AND $2::text IS DISTINCT FROM o.door_node_id
        RETURNING was.entrance_node_id AS before`,
      [organizationId, nodeId]
    );
    if (rows.length === 0) throw refuse(409, 'same_machine', 'the entrance has to be another machine than the door');
    const { before } = rows[0];
    if (before && before !== nodeId) {
      const reason = manualReason('it was the entrance for links');
      await client.query(
        `UPDATE nodes SET is_quarantined = TRUE, is_healthy = FALSE, quarantine_reason = $2, updated_at = NOW() WHERE id = $1`,
        [before, reason]
      );
      await require('./RevocationEngine').revokeNodeKeys([before], {
        reason: `quarantine: ${reason}`,
        actorId: actor.user.id,
        client
      });
      await require('./AclEngine').bumpEpoch('netmap', client);
    }
    return before;
  });
  if (before && before !== nodeId) {
    await tell('NODE_QUARANTINE', organizationId, actor, {
      severity: 'warn',
      targetId: before,
      targetType: 'node',
      message: `Node ${before} quarantined: it was the entrance for links`
    });
  }
  if (before !== nodeId) {
    await tell('LINK_ENTRANCE_CHOSEN', organizationId, actor, {
      severity: 'warn',
      targetId: nodeId || before,
      targetType: 'node',
      message: nodeId
        ? 'A device takes visitors with a link from the Internet'
        : 'No device takes visitors from the Internet any more',
      metadata: { before, after: nodeId }
    });
  }
}

async function isVisible(nodeId, seesHidden) {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM nodes n JOIN compartments h ON h.is_hidden
        AND h.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}')) WHERE n.id = $1`,
    [nodeId]
  );
  return seesHidden || rowCount === 0;
}

const REFUSED = {
  signed_list: 'the devices of this organization are on a signed list, and links are not',
  no_door: 'no device opens pages over https now',
  no_entrance: 'no device takes visitors from the Internet',
  same_machine: 'the entrance has to be another machine than the door and than this server',
  old_program: 'the program of the door or of the entrance is too old for links',
  foreign_certificates: 'others can get certificates for these names, and could read what passes at the entrance',
  records_unread: 'nobody could read for three days who can get certificates for these names',
  no_certificate: shown('NeroNet has no certificate for the pages yet')
};

async function create(organizationId, { serviceId, secretSha256, minutes }, actor) {
  const state = await stateOf(organizationId);
  let reason = await reasonOf(state);
  if (!reason && (await sameAsConsole(state.endpoints))) reason = 'same_machine';
  if (reason) throw refuse(409, reason, REFUSED[reason]);
  // The records as they are now: the last look may be weeks old.
  const { problem } = await require('./DoorCertificates').check(organizationId);
  if (problem) {
    const silent = problem === 'dns_silent';
    throw refuse(
      409,
      silent ? problem : 'foreign_certificates',
      silent
        ? 'the name servers do not answer, so nobody knows who can get certificates: try again'
        : REFUSED.foreign_certificates,
      { problem }
    );
  }

  const made = await access().change(organizationId, async (client) => {
    const maker = await authorize(client, actor);
    const now = await stateOf(organizationId, client);
    const why = await reasonOf(now, client);
    if (why) throw refuse(409, why, REFUSED[why]);
    const service = await access().requireService(client, organizationId, serviceId, actor.seesHidden);
    const device = { door_node_id: now.door_node_id, device_capabilities: now.door_capabilities };
    if (!DoorPages.isOpen({ ...service, ...device, device_networks: now.door_networks }, now)) {
      throw refuse(409, 'not_a_page', 'only a page that the door opens over https can have a link');
    }
    const not = whyNot(service, now, await neverShared(organizationId, client));
    if (not) throw refuse(400, 'not_for_a_link', `${service.name} cannot be opened with a link`, { why: not });
    const { rows: running } = await client.query(
      `SELECT COUNT(*)::int AS all, COUNT(*) FILTER (WHERE service_id = $2)::int AS here
         FROM service_links WHERE organization_id = $1 AND ends_at > NOW()`,
      [organizationId, serviceId]
    );
    if (running[0].all >= MAX_LINKS) throw refuse(409, 'too_many_links', `at most ${MAX_LINKS} links at a time`);
    if (running[0].here >= MAX_FOR_A_SERVICE) {
      throw refuse(409, 'too_many_links_for_service', `at most ${MAX_FOR_A_SERVICE} links for one page at a time`);
    }
    const { rows } = await client
      .query(
        `INSERT INTO service_links (id, organization_id, service_id, secret_sha256, ends_at, created_by)
         VALUES ('lnk-' || encode(gen_random_bytes(8), 'hex'), $1, $2, $3, NOW() + $4::int * INTERVAL '1 minute', $5)
         RETURNING id, service_id`,
        [organizationId, serviceId, secretSha256, minutes, maker.id]
      )
      .catch((err) => {
        if (err.code !== '23505') throw err;
        throw refuse(409, 'secret_in_use', 'this secret was used before: make a new one');
      });
    return { ...rows[0], service: service.name };
  });

  await tell('LINK_CREATED', organizationId, actor, {
    severity: 'warn',
    targetId: made.service_id,
    message: `${actor.user.username} made a link that opens ${made.service} from the Internet`,
    metadata: { link: made.id, minutes }
  });
  const [link] = await read(organizationId, state, { seesHidden: actor.seesHidden, id: made.id });
  return { link, dns: { name: link?.name, type: 'A', value: publicAddress(state.endpoints) } };
}

async function takeBack(organizationId, id, actor) {
  const taken = await access().change(
    organizationId,
    async (client) => {
      await authorize(client, actor);
      const visible = await access().visibleOf(organizationId, actor.seesHidden);
      const { rows } = await client.query(
        `DELETE FROM service_links l USING services s WHERE l.id = $1 AND l.organization_id = $2 AND s.id = l.service_id
            AND s.id = ANY($3) RETURNING l.id, l.service_id, l.ends_at, s.name AS service`,
        [id, organizationId, [...visible]]
      );
      if (rows.length === 0) throw refuse(404, 'no_such_link', 'no such link');
      return rows[0];
    },
    // Closing is never refused.
    { judged: false }
  );
  await tell('LINK_TAKEN_BACK', organizationId, actor, {
    targetId: taken.service_id,
    message: `${actor.user.username} took back a link to ${taken.service}`,
    metadata: { link: taken.id, ends_at: taken.ends_at }
  });
}

/**
 * Takes away what is over: by its time, or by what it was made for (migration 152 sets the end then). Also a page that has
 * become one that never has a link. Every instance runs it; whoever comes second finds none.
 */
async function endExpired() {
  if (!isPostgres()) return 0;
  const { rows } = await getPgPool().query(
    `SELECT l.id, l.organization_id, o.search_domain, o.slug AS org_slug, s.id AS service_id, s.name, s.description, s.kind,
            s.port, s.lan_port, s.lan_host, s.dns_label,
            l.ends_at <= NOW() OR l.created_by IS NULL OR NOT runs_organisation(l.created_by, l.organization_id) AS over
       FROM service_links l JOIN services s ON s.id = l.service_id JOIN organizations o ON o.id = l.organization_id`
  );
  if (rows.length === 0) return 0;
  const never = new Map();
  for (const org of new Set(rows.map((l) => l.organization_id))) never.set(org, await neverShared(org, getPgPool()));
  const over = rows
    .filter((l) => l.over || whyNot({ ...l, id: l.service_id }, l, never.get(l.organization_id)))
    .map((l) => l.id);
  if (over.length === 0) return 0;
  const ended = await access().change(
    null,
    async (client) =>
      (
        await client.query(
          `DELETE FROM service_links l USING services s WHERE l.id = ANY($1) AND s.id = l.service_id
           RETURNING l.id, l.organization_id, l.service_id, l.ends_at, s.name AS service`,
          [over]
        )
      ).rows,
    { judged: false }
  );
  for (const link of ended) {
    await tell('LINK_ENDED', link.organization_id, null, {
      targetId: link.service_id,
      message: `A link to ${link.service} ended`,
      metadata: { link: link.id, ends_at: link.ends_at }
    });
  }
  return ended.length;
}

/** When the links of a door were last used, as its device says. The same comes again with every report. */
async function record(nodeId, said) {
  await getPgPool().query(
    `UPDATE service_links l SET last_used_at = LEAST(said.at, NOW()),
            first_used_at = COALESCE(l.first_used_at, LEAST(said.at, NOW()))
       FROM unnest($2::text[], $3::timestamptz[]) AS said(id, at), organizations o
      WHERE o.door_node_id = $1 AND l.organization_id = o.id AND l.id = said.id
        AND LEAST(said.at, NOW()) > COALESCE(l.last_used_at, '-infinity')`,
    [nodeId, said.map((s) => s.id), said.map((s) => s.at)]
  );
}

const tell = (eventType, organizationId, actor, more) =>
  logAuditEvent({
    eventType,
    organizationId,
    severity: 'info',
    actorUserId: actor?.user?.id,
    actorUsername: actor?.user?.username,
    targetType: 'service',
    ipAddress: actor?.ipAddress,
    ...more
  });

module.exports = {
  ENTRANCE_CAPABILITY,
  DOOR_CAPABILITY,
  MAX_MINUTES,
  MIN_MINUTES,
  chooseEntrance,
  create,
  endExpired,
  forNode,
  given,
  list,
  record,
  rulesOf,
  takeBack
};
