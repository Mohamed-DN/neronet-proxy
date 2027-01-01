/**
 * What a gateway or an exit filters names with (ADR 0072): the lists this server fetches (NameLists.js), or the filter that
 * the home has already, to which it then passes every question. Never both, or nobody could tell which one closed a page.
 *
 * An administrator chooses for each device, because a filter at home is only near the device at home. The names that people
 * asked for are not reported by the device and not kept anywhere.
 */
const net = require('net');
const { domainToASCII, domainToUnicode } = require('url');
const { getPgPool, isPostgres } = require('../db/index');
const { effectiveSearchDomain } = require('../utils/meshNames');
const { getDistributedLeaderService } = require('./DistributedLeaderService');
const { EXIT_ROLES } = require('./ExitService');
const NameLists = require('./NameLists');
const { hiddenNode } = require('./HiddenGroups');
const { shown } = require('../utils/products');

/** What a device that can do it reports at registration. */
const CAPABILITY = 'name-filter-v1';
const DEFAULT_ORG = 'org-default';
const MAX_EXCEPTIONS = 500;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

const HOME = new net.BlockList();
HOME.addSubnet('10.0.0.0', 8);
HOME.addSubnet('172.16.0.0', 12);
HOME.addSubnet('192.168.0.0', 16);

/** The address of a filter at home as the device takes it. The device looks at it again by itself. */
function parseResolver(value) {
  const [, address, port = '53'] =
    /^([\d.]{7,15})(?::(\d{1,5}))?$/.exec(typeof value === 'string' ? value.trim() : '') || [];
  if (!net.isIPv4(address) || !HOME.check(address) || Number(port) < 1 || Number(port) > 65535) {
    throw refuse(400, 'not_a_home_address', 'the filter is an address of the home network, such as 192.168.7.5');
  }
  return `${address}:${Number(port)}`;
}

function parseLists(value) {
  if (!Array.isArray(value) || value.length > 10 || !value.every((id) => Object.hasOwn(NameLists.LISTS, id))) {
    throw refuse(400, 'invalid_request', `lists must be some of ${Object.keys(NameLists.LISTS).join(', ')}`);
  }
  return Object.keys(NameLists.LISTS).filter((id) => value.includes(id));
}

/** A name as it is kept, whether or not it is one. People paste them from the bar of a browser. */
function nameOf(value) {
  if (typeof value !== 'string') return '';
  const name = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/:?#].*$/, '')
    .replace(/^\*\.|\.$/g, '');
  // bücher.de is asked for as xn--bcher-kva.de.
  return domainToASCII(name) || name;
}

function parseExceptions(value) {
  if (!Array.isArray(value) || value.length > MAX_EXCEPTIONS) {
    throw refuse(400, 'too_many_names', `there can be ${MAX_EXCEPTIONS} exceptions`);
  }
  const names = value.map(nameOf);
  const wrong = names.findIndex((name) => !NameLists.isName(name));
  if (wrong >= 0) throw refuse(400, 'not_a_name', `${String(value[wrong]).slice(0, 100)} is not the name of a site`);
  return [...new Set(names)].sort();
}

/** For the network map of a device; null when it filters nothing. */
async function forNode(node) {
  if (!isPostgres() || node.is_quarantined || !(node.node_capabilities || []).includes(CAPABILITY)) return null;
  const { rows } = await getPgPool().query(
    `SELECT f.mode, f.resolver, o.id, o.name_exceptions, o.search_domain, o.slug,
            ARRAY(SELECT l.sha256::text FROM name_lists l WHERE l.sha256 IS NOT NULL AND (l.id = ANY(o.name_lists)
                     OR l.id = ANY($3) AND o.name_lists && $3 AND NOT EXISTS (SELECT 1 FROM name_lists w
                          WHERE w.id = ANY($3) AND w.id = ANY(o.name_lists) AND w.sha256 IS NOT NULL))
                   ORDER BY l.id) AS lists
       FROM name_filters f JOIN organizations o ON o.id = $2 WHERE f.node_id = $1`,
    [node.id, node.organization_id || DEFAULT_ORG, NameLists.EITHER]
  );
  const [row] = rows;
  if (!row) return null;
  if (row.mode === 'own') return { resolver: row.resolver };
  // A list must not close the way to the network itself.
  const needed = await require('./OrgService').outsideHosts(row.id);
  const allowed = [...needed, effectiveSearchDomain(row.search_domain, row.slug), ...row.name_exceptions];
  return { lists: row.lists, allowed: [...new Set(allowed.filter(NameLists.isName))].sort() };
}

/** Keeps what a device says of its filter. */
const record = (nodeId, said) =>
  getPgPool().query(
    `UPDATE name_filters SET state = $2, entries = $3 WHERE node_id = $1 AND (state IS DISTINCT FROM $2 OR entries <> $3)`,
    [nodeId, said.state, said.entries || 0]
  );

/** The page of an administrator. A device answers names for others when it is a gateway or an exit. */
async function overview(organizationId, { sight }) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT n.id, n.name, n.is_healthy, $2 = ANY(n.node_capabilities) AS ready, f.mode, f.resolver, f.state, f.entries
       FROM nodes n LEFT JOIN name_filters f ON f.node_id = n.id
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND n.device_kind = 'mesh' AND NOT n.is_quarantined
        AND (n.profile_gateway_endpoint IS NOT NULL OR n.role = ANY($3))
        AND NOT ${hiddenNode('n', '$4')}
      ORDER BY (n.profile_gateway_endpoint IS NULL), LOWER(n.name), n.id`,
    [organizationId, CAPABILITY, EXIT_ROLES, sight]
  );
  const org = await pool.query('SELECT name_lists, name_exceptions FROM organizations WHERE id = $1', [organizationId]);
  return {
    lists: (await NameLists.overview()).map((list) => ({ ...list, on: org.rows[0].name_lists.includes(list.id) })),
    exceptions: org.rows[0].name_exceptions.map(domainToUnicode),
    devices: rows.map((r) => ({
      id: r.id,
      name: r.name,
      online: Boolean(r.is_healthy),
      ready: Boolean(r.ready),
      mode: r.mode || 'none',
      resolver: r.resolver ?? null,
      state: r.state ?? null,
      entries: r.entries || 0
    }))
  };
}

/**
 * The devices of a person whose names are answered by the filter of a home, whose owner can see them there, and the domains
 * that a home answers for any of their devices (ADR 0105).
 */
async function seenBy(organizationId, userId) {
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const own = [...people].filter(([, p]) => p.person_id === userId).map(([id]) => id);
  const gateway = `CASE WHEN d.device_kind = 'profile' THEN COALESCE(d.gateway_node_id, (SELECT g.id FROM nodes g
              WHERE g.organization_id = d.organization_id AND g.is_default_profile_gateway LIMIT 1)) END`;
  const theirs = `COALESCE(d.organization_id, '${DEFAULT_ORG}') = $3 AND (d.user_id = $2 OR d.id = ANY($1)) AND d.pass_ends_at IS NULL`;
  const { rows } = await getPgPool().query(
    `SELECT d.name FROM nodes d JOIN name_filters f ON f.mode = 'own' AND f.node_id = COALESCE(d.exit_node_id, ${gateway})
      WHERE ${theirs} ORDER BY LOWER(d.name), d.id`,
    [own, userId, organizationId]
  );
  const { rows: split } = await getPgPool().query(
    `SELECT DISTINCT unnest(s.domains) AS domain FROM nodes d JOIN split_dns s ON s.node_id IN (d.exit_node_id, ${gateway})
      WHERE ${theirs} ORDER BY 1`,
    [own, userId, organizationId]
  );
  return { devices: rows.map((r) => r.name), domains: split.map((r) => domainToUnicode(r.domain)) };
}

/** What one device filters with: `none`, `lists`, or `own` with the address of the filter. */
async function choose(organizationId, nodeId, { mode, resolver }, actor) {
  const device = (await overview(organizationId, actor)).devices.find((d) => d.id === nodeId);
  if (!device) throw refuse(404, 'unknown_device', 'this device does not answer names for others');
  if (!['none', 'lists', 'own'].includes(mode)) throw refuse(400, 'invalid_request', 'mode must be none, lists or own');
  if (mode !== 'none' && !device.ready) {
    throw refuse(409, 'device_too_old', shown('the NeroNet on this device can not filter names yet: update it first'));
  }
  const at = mode === 'own' ? parseResolver(resolver) : null;
  if (mode === 'none') {
    await getPgPool().query('DELETE FROM name_filters WHERE node_id = $1', [nodeId]);
  } else {
    await getPgPool().query(
      `INSERT INTO name_filters (node_id, mode, resolver) VALUES ($1, $2, $3)
       ON CONFLICT (node_id) DO UPDATE SET mode = $2, resolver = $3, state = NULL, entries = 0`,
      [nodeId, mode, at]
    );
  }
  await require('./AclEngine').bumpNetmap();
  return { device, resolver: at };
}

/** Which lists the organisation uses, and what they never close. */
async function settle(organizationId, { lists, exceptions }) {
  const wanted = [lists && parseLists(lists), exceptions && parseExceptions(exceptions)];
  const { rows } = await getPgPool().query(
    `UPDATE organizations o SET name_lists = COALESCE($2, o.name_lists), name_exceptions = COALESCE($3, o.name_exceptions)
       FROM organizations was WHERE o.id = $1 AND was.id = o.id
     RETURNING was.name_lists AS lists_before, was.name_exceptions AS exceptions_before, o.name_lists AS lists,
               o.name_exceptions AS exceptions`,
    [organizationId, wanted[0] ?? null, wanted[1] ?? null]
  );
  await require('./AclEngine').bumpNetmap();
  return rows[0];
}

let timer = null;
function startSweeper(intervalMs = 15_000) {
  if (timer || !isPostgres()) return;
  timer = setInterval(() => {
    getDistributedLeaderService()
      .executeAsLeader('name-lists', NameLists.sweep)
      .catch(() => {}); // said in the log there
  }, intervalMs);
  timer.unref();
}

module.exports = { CAPABILITY, nameOf, parseResolver, forNode, record, overview, seenBy, choose, settle, startSweeper };
