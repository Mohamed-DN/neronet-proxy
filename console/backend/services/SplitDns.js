/**
 * The names that a gateway or an exit asks of a resolver in its own home, and of nobody else (ADR 0105), which others call
 * split DNS. Every other name goes where it went before, so the home hears of no other.
 *
 * An administrator chooses for each device, because a resolver at home is only near the device at home. The device looks at
 * the address and the endings again by itself, and reports nothing of what people asked for.
 */
const { domainToUnicode } = require('url');
const { getPgPool, isPostgres } = require('../db/index');
const { effectiveSearchDomain } = require('../utils/meshNames');
const { EXIT_ROLES } = require('./ExitService');
const { hiddenNode } = require('./HiddenGroups');
const { nameOf, parseResolver } = require('./NameFilter');
const NameLists = require('./NameLists');
const { shown } = require('../utils/products');

/** What a device that can do it reports at registration. */
const CAPABILITY = 'split-dns-v1';
const DEFAULT_ORG = 'org-default';
const MAX_DOMAINS = 16;
/** Endings of one word that nobody has on the Internet. Any other would send the names of a whole country home. */
const OWN_ENDINGS = ['internal', 'lan', 'home', 'intranet', 'private', 'corp', 'localdomain'];

/** As `com`, but of two words in some countries: co.uk. */
const OF_A_COUNTRY = /^(co|com|net|org|gov|gob|edu|ac|or|ne|go|mil|ltd|plc)\.[a-z]{2}$/;

const refuse = (status, code, message, more) => Object.assign(new Error(message), { status, code, ...more });

const under = (name, ending) => name === ending || name.endsWith(`.${ending}`);

/** The endings as they are kept, in the order of the page. */
function parseDomains(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_DOMAINS) {
    throw refuse(400, 'domain_count', `there can be 1 to ${MAX_DOMAINS} domains`);
  }
  const names = value.map(nameOf);
  const wrong = names.findIndex(
    (name) =>
      !(NameLists.isName(name) || OWN_ENDINGS.includes(name)) ||
      // Asked backwards, addresses list a home. And devices ask for .local by themselves, never a server.
      (under(name, 'arpa') && name !== 'home.arpa') ||
      under(name, 'local') ||
      OF_A_COUNTRY.test(name)
  );
  if (wrong >= 0) {
    const name = String(value[wrong]).slice(0, 100);
    throw refuse(400, 'not_a_domain', `${name} is not a domain that can be asked of a home`, { domain: name });
  }
  return [...new Set(names)];
}

/** The names that lead to NeroNet itself: the way in must not hang on a resolver of one home. */
async function neededBy(organizationId) {
  const { rows } = await getPgPool().query('SELECT search_domain, slug FROM organizations WHERE id = $1', [
    organizationId
  ]);
  return [
    ...(await require('./OrgService').outsideHosts(organizationId)),
    ...rows.map((r) => effectiveSearchDomain(r.search_domain, r.slug))
  ];
}
/** The first of these names that one of the domains would take, or null. */
const takenBy = (domains, needed) => needed.find((host) => domains.some((domain) => under(host, domain))) ?? null;

/** For the network map of a device; null when it asks no home. A name of NeroNet can have moved below a domain since. */
async function forNode(node) {
  if (!isPostgres() || node.is_quarantined || !(node.node_capabilities || []).includes(CAPABILITY)) return null;
  const { rows } = await getPgPool().query('SELECT domains, resolver FROM split_dns WHERE node_id = $1', [node.id]);
  if (!rows[0]) return null;
  const needed = await neededBy(node.organization_id || DEFAULT_ORG);
  const domains = rows[0].domains.filter((domain) => !takenBy([domain], needed));
  return domains.length > 0 ? { domains, resolver: rows[0].resolver } : null;
}

/** Keeps what a device says of its resolver. */
const record = (nodeId, { state }) =>
  getPgPool().query('UPDATE split_dns SET state = $2 WHERE node_id = $1 AND state IS DISTINCT FROM $2', [
    nodeId,
    state
  ]);

/** The page of an administrator. A device answers names for others when it is a gateway or an exit. */
async function overview(organizationId, { sight }) {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.name, n.is_healthy, $2 = ANY(n.node_capabilities) AS ready, s.domains, s.resolver, s.state
       FROM nodes n LEFT JOIN split_dns s ON s.node_id = n.id
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND n.device_kind = 'mesh' AND NOT n.is_quarantined
        AND (n.profile_gateway_endpoint IS NOT NULL OR n.role = ANY($3))
        AND NOT ${hiddenNode('n', '$4')}
      ORDER BY (n.profile_gateway_endpoint IS NULL), LOWER(n.name), n.id`,
    [organizationId, CAPABILITY, EXIT_ROLES, sight]
  );
  const needed = rows.some((r) => r.domains) ? await neededBy(organizationId) : [];
  return {
    devices: rows.map((r) => ({
      id: r.id,
      name: r.name,
      online: Boolean(r.is_healthy),
      ready: Boolean(r.ready),
      domains: (r.domains || []).map(domainToUnicode),
      resolver: r.resolver ?? null,
      // One of its domains does not count, because NeroNet needs this name.
      in_use: takenBy(r.domains || [], needed),
      state: r.state ?? null
    }))
  };
}

/** Which names a device asks of its home; no domains is none. */
async function choose(organizationId, nodeId, { domains, resolver }, actor) {
  const device = (await overview(organizationId, actor)).devices.find((d) => d.id === nodeId);
  if (!device) throw refuse(404, 'unknown_device', 'this device does not answer names for others');
  if (Array.isArray(domains) && domains.length === 0) {
    await getPgPool().query('DELETE FROM split_dns WHERE node_id = $1', [nodeId]);
    await require('./AclEngine').bumpNetmap();
    return { device, now: null };
  }
  if (!device.ready) {
    throw refuse(409, 'device_too_old', shown('the NeroNet on this device can not do this yet: update it first'));
  }
  const now = { domains: parseDomains(domains), resolver: parseResolver(resolver) };
  const taken = takenBy(now.domains, await neededBy(organizationId));
  if (taken) {
    throw refuse(409, 'domain_in_use', shown('NeroNet needs this domain itself: choose a narrower one'), {
      domain: taken
    });
  }
  await getPgPool().query(
    `INSERT INTO split_dns (node_id, domains, resolver) VALUES ($1, $2, $3)
     ON CONFLICT (node_id) DO UPDATE SET domains = $2, resolver = $3, state = NULL`,
    [nodeId, now.domains, now.resolver]
  );
  await require('./AclEngine').bumpNetmap();
  return { device, now };
}

module.exports = { CAPABILITY, forNode, record, overview, choose };
