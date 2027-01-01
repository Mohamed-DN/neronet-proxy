/**
 * Services (ADR 0053): something that runs on a device, with a name and the people who may use it.
 *
 * blocksOf and admit turn the lists into access rules; AclEngine.listRules adds them to the stored ones, so the nodes,
 * the simulator, the effect preview and the policy tests all judge the same set.
 */
const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const { getPgPool, isPostgres, transaction } = require('../db/index');
const { NOT_FREE } = require('../utils/deviceName');
const { retryDeadlock } = require('../utils/retryDeadlock');
const logger = require('../utils/logger');
const { steadyMs } = require('../utils/steadyClock');
const { CAPABILITY: END_CAPABILITY, lastEnd } = require('../utils/ends');
const ServiceNames = require('./ServiceNames');
const AccessGroups = require('./AccessGroups');
const { NONE, EVERYTHING, hiddenNode } = require('./HiddenGroups');

const DEFAULT_ORG = 'org-default';
/** Before every stored rule, whose lowest order number is 0. */
const ALLOW_ORDER = -2;
const BLOCK_ORDER = -1;

const KINDS = [
  'web',
  'web_secure',
  'files_smb',
  'files_nfs',
  'desktop',
  'ssh',
  'printer',
  'camera',
  'network',
  'other'
];
/** Where neronet-desk shows a screen (ADR 0057). A desktop on another port is somebody else's program. */
const SCREEN_PORT = 7610;
/** A whole home network (ADR 0061). It has no port, so no access rule stands for it: its list goes to the nodes as it is. */
const NETWORK = 'network';
const MIN_MINUTES = 15;
const MAX_MINUTES = 366 * 24 * 60;
const MAX_REQUEST_MINUTES = 30 * 24 * 60;
const MAX_SERVICES = 200;
const MAX_GRANTS = 200;
const MAX_PENDING_PER_PERSON = 20;
/** Taken back ones too: asking and taking back again and again would ring at the administrators each time. */
const MAX_ASKED_A_DAY = 30;

const newId = (prefix) => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;

/**
 * What the services of an organisation say, as one rule each: everybody is kept out of its port. `admits` names the
 * addresses of the devices on its list, which admit() lets in, and until when.
 *
 * No clock is read here, as in DevicePersonService: a grant counts until a sweep removes it, or says that it is outside its
 * hours, and moves the version of the netmap, because two builds at one version must be the same document.
 *
 * With `everyHour` the hours count for nothing. For the policy tests: an access that opens tomorrow is judged today.
 */
async function blocksOf(organizationId, client = getPgPool(), { everyHour = false } = {}) {
  if (!isPostgres()) return [];
  const { rows } = await client.query(
    `SELECT s.id, s.name, s.protocol, s.port, s.created_at, host_node.overlay_ipv4 AS address,
            g.subject, g.user_id, g.ends_at, device.overlay_ipv4 AS device_address
       FROM services s
       JOIN nodes host_node ON host_node.id = s.node_id AND COALESCE(host_node.organization_id, '${DEFAULT_ORG}') = $1
       LEFT JOIN ${everyHour ? 'service_admissions_all' : 'service_admissions'} g ON g.service_id = s.id
       LEFT JOIN nodes device ON device.id = g.node_id AND COALESCE(device.organization_id, '${DEFAULT_ORG}') = $1
      WHERE s.organization_id = $1 AND host_node.overlay_ipv4 IS NOT NULL AND s.port IS NOT NULL
      ORDER BY s.id, g.id`,
    [organizationId]
  );
  if (rows.length === 0) return [];
  const byPerson = rows.some((r) => r.user_id) ? await addressesByPerson(organizationId, client) : new Map();
  const everybody = rows.some((r) => r.subject === 'everyone') ? await allAddresses(organizationId, client) : [];

  const services = new Map();
  // What the entrance for links reaches is decided by the links, whoever put it on a list, and nobody reaches it (ADR 0092).
  const entrance = await require('./Links').given(organizationId, client);
  for (const row of rows) {
    if (!services.has(row.id)) services.set(row.id, { ...row, admits: new Map() });
    const { admits } = services.get(row.id);
    const addresses = row.subject === 'everyone' ? everybody : byPerson.get(row.user_id) || [row.device_address];
    for (const address of addresses.filter(Boolean)) {
      admits.set(address, [...(admits.get(address) || []), row.ends_at]);
    }
  }
  for (const service of entrance?.address ? services.values() : []) {
    if (service.address === entrance.address) service.admits.clear();
    service.admits.delete(entrance.address);
    const ends = entrance.links.filter((l) => l.service_id === service.id).map((l) => l.ends_at);
    if (ends.length > 0) service.admits.set(entrance.address, ends);
  }
  return [...services.values()].map(({ id, name, protocol, port, address, admits, created_at }) => ({
    id: `${id}-block`,
    service_id: id,
    priority: BLOCK_ORDER,
    source_cidr: '0.0.0.0/0',
    destination_cidr: `${address}/32`,
    protocol,
    port_start: port,
    port_end: port,
    action: 'DROP',
    description: name,
    enabled: true,
    organization_id: organizationId,
    created_at,
    admits: [...admits.keys()].sort().map((address) => ({ address, until: lastEnd(admits.get(address)) }))
  }));
}

/**
 * The whole rule set: the stored rules, the blocks of the services, and an ACCEPT for each device a service admits.
 * A device that a stored rule drops on that port is not let in: what an administrator closed stays closed. What closes a
 * pass (ADR 0090) is none of those: it stands behind its services, not before them.
 *
 * Worked out from the rules given, so that a change can be judged before it is saved: give it the stored rules as they
 * would be, with the blocks among them, and it answers with the ACCEPT rules of that moment.
 */
function admit(rules) {
  const { byEvaluationOrder } = require('./AclEngine');
  const stored = rules.filter((r) => !r.service_id).sort(byEvaluationOrder);
  const written = stored.filter((r) => !r.pass);
  const blocks = rules.filter((r) => r.admits);
  const allows = blocks.flatMap((block) => {
    const { admits, ...rule } = block;
    const stops = dropFor(written, block);
    return admits
      .filter(({ address }) => !stops(address))
      .map(({ address, until }) => ({
        ...rule,
        id: `${rule.service_id}-allow-${address}`,
        priority: ALLOW_ORDER,
        source_cidr: `${address}/32`,
        action: 'ACCEPT',
        ...(until && { until })
      }));
  });
  return [...allows, ...blocks, ...stored].sort(byEvaluationOrder);
}

/** For the port of a service: the stored rule that drops what an address sends there, or null. */
function dropFor(stored, { destination_cidr: destination, protocol, port_start: port }) {
  const { covers, portRangeOf } = require('./AclEngine');
  const address = destination.split('/')[0];
  const deciding = stored.filter((rule) => {
    const { start, end } = portRangeOf(rule);
    const same = ['ALL', protocol].includes(String(rule.protocol || 'ALL').toUpperCase());
    return same && port >= start && port <= end && covers(rule, 'destination', address);
  });
  if (!deciding.some((rule) => rule.action === 'DROP')) return () => null;
  return (source) => {
    const first = deciding.find((rule) => covers(rule, 'source', source));
    return first && first.action === 'DROP' ? first : null;
  };
}

/**
 * Who may ask for the screen of a device, with the names its owner reads in the question, and the name that stands in
 * their browser's address bar; null when it shares none. Only that device is told, and only about these people and those
 * of their devices that its netmap names already (`identities`).
 */
async function screenOf(node, identities) {
  if (!isPostgres() || node.is_quarantined) return null;
  const client = getPgPool();
  const { ACTIVE_MEMBER } = require('./DevicePersonService');
  const { rows } = await client.query(
    `SELECT u.id, u.username AS name, s.dns_label, ARRAY_AGG(g.ends_at) AS ends
       FROM services s
       LEFT JOIN service_admissions g ON g.service_id = s.id AND g.subject IN ('user', 'everyone')
       LEFT JOIN users u ON (g.subject = 'everyone' OR u.id = g.user_id) AND g.id IS NOT NULL AND ${ACTIVE_MEMBER}
      WHERE s.organization_id = $1 AND s.node_id = $2 AND s.kind = 'desktop' AND s.protocol = 'TCP' AND s.port = $3
        AND s.lan_host IS NULL
      GROUP BY u.id, s.id ORDER BY u.id`,
    [node.organization_id || DEFAULT_ORG, node.id, SCREEN_PORT]
  );
  if (rows.length === 0) return null;
  // The one the pages link to, or the browser would ask under a name the screen does not know.
  const named = (await ServiceNames.waitingFor(node.organization_id || DEFAULT_ORG)).length === 0;
  const name = (named && ServiceNames.fullName(rows[0].dns_label, node)) || require('./NetmapService').meshNameOf(node);
  const knowsEnds = (node.node_capabilities || []).includes(END_CAPABILITY);
  const guests = rows.filter((r) => r.id);
  const people = guests.map((r) => {
    const until = knowsEnds && lastEnd(r.ends);
    return { id: r.id, name: r.name, ...(until && { until }) };
  });
  const known = new Set(people.map((p) => p.id));
  // The question also says which device is asking, by the name its owner gave it.
  const theirs = identities.filter((i) => known.has(i.person_id)).map((i) => i.node_id);
  const { rows: devices } = await client.query('SELECT id, name FROM nodes WHERE id = ANY($1) ORDER BY id', [theirs]);
  return { ...(name && { name }), people, devices };
}

/** For a whole network: the stored rule that closes all of it to an address, or null. */
function networkDrop(stored, network, carriers) {
  const judge = require('./WholeNetwork').judgeOf(stored, network, carriers);
  return (source) => judge(source).by;
}

/** Everybody's devices. A pass is nobody's: it reaches what was chosen for it. */
async function allAddresses(organizationId, client) {
  const { rows } = await client.query(
    `SELECT overlay_ipv4 FROM nodes
      WHERE COALESCE(organization_id, '${DEFAULT_ORG}') = $1 AND overlay_ipv4 IS NOT NULL AND pass_ends_at IS NULL`,
    [organizationId]
  );
  return rows.map((r) => r.overlay_ipv4);
}

/** The overlay addresses of the devices that stand for each person, as Map(user id -> addresses). */
async function addressesByPerson(organizationId, client) {
  const people = await require('./DevicePersonService').peopleOf(organizationId, client);
  const { rows } = await client.query(
    'SELECT id, overlay_ipv4 FROM nodes WHERE id = ANY($1) AND overlay_ipv4 IS NOT NULL ORDER BY id',
    [[...people.keys()]]
  );
  const addresses = new Map();
  for (const { id, overlay_ipv4: address } of rows) {
    const person = people.get(id).person_id;
    addresses.set(person, [...(addresses.get(person) || []), address]);
  }
  return addresses;
}

function refuse(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Change services in one transaction: written, judged by the policy tests (ADR 0028) as the rules now stand, and
 * undone when one breaks. The version moves with it, so nodes hear of it at once. Not `judged` is what ends by itself:
 * there is nobody to tell, and access would stay open for good.
 */
async function change(organizationId, work, { opensOrCloses = true, judged = true } = {}) {
  const together = oneOfSeveral.getStore();
  return together ? work(together) : inOneTransaction(organizationId, work, { opensOrCloses, judged });
}

/** The transaction of a list of changes, for those that are made inside it (changeTogether). */
const oneOfSeveral = new AsyncLocalStorage();

/**
 * Several changes of services and groups, all or none (ADR 0108): whatever `work` calls in this file and in AccessGroups
 * is written in one transaction, and judged once, when all of it is there. `last` runs right before the commit, for the
 * record. With `dry` all of it is undone again, and only what `work` answered is left.
 */
const changeTogether = (organizationId, work, { last, dry = false } = {}) =>
  inOneTransaction(organizationId, (client) => oneOfSeveral.run(client, () => work(client)), { last, dry });

async function inOneTransaction(
  organizationId,
  work,
  { opensOrCloses = true, judged = true, last = null, dry = false }
) {
  const AclEngine = require('./AclEngine');
  const AclPolicyGuard = require('./AclPolicyGuard');
  const run = () =>
    retryDeadlock(async () => {
      const client = await getPgPool().connect();
      try {
        await client.query('BEGIN');
        const result = await work(client);
        if (opensOrCloses) {
          const failures = judged
            ? await AclPolicyGuard.failingTests({
                organizationId,
                defaultPolicy: await AclPolicyGuard.defaultPolicyOf(organizationId),
                client
              })
            : [];
          if (failures.length > 0) throw AclPolicyGuard.refusal(failures);
          if (!dry) await AclEngine.bumpEpoch('acl', client);
        }
        if (last) await last(client, result);
        // What the database checks at the commit has to be known before somebody is asked to approve.
        if (dry) await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        await client.query(dry ? 'ROLLBACK' : 'COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    });
  return opensOrCloses ? AclPolicyGuard.withPolicyLock(run) : run();
}

/**
 * A device of the organisation the caller may know of, or a 404: a hidden one answers like one that is not there. No pass:
 * it runs nothing for others, and what it reaches was chosen when it was made.
 */
async function requireDevice(client, organizationId, nodeId, sight, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT n.id, n.pass_ends_at FROM nodes n WHERE n.id = $1 AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2
        AND NOT ${hiddenNode('n', '$3')}${lock ? ' FOR UPDATE' : ''}`,
    [nodeId, organizationId, sight]
  );
  if (rows.length === 0) throw refuse(404, 'no_such_device', 'no such device');
  if (rows[0].pass_ends_at) throw require('./Passes').isAPass();
}

async function requireService(client, organizationId, serviceId, sight) {
  const { rows } = await client.query(
    `SELECT s.* FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = $1 AND s.organization_id = $2 AND NOT ${hiddenNode('n', '$3')} FOR UPDATE OF s`,
    [serviceId, organizationId, sight]
  );
  if (rows.length === 0) throw refuse(404, 'no_such_service', 'no such service');
  return rows[0];
}

/** A decoy answers on its port in place of whatever is there. The caller holds the row of the device, as create in DecoyService does. */
async function requireNoDecoy(client, { node_id: nodeId, protocol, port }) {
  if (protocol !== 'TCP') return;
  const { rows } = await client.query('SELECT 1 FROM decoys WHERE node_id = $1 AND port = $2', [nodeId, port]);
  if (rows.length > 0) throw refuse(409, 'port_has_decoy', 'this port of the device is a decoy');
}

const portTaken = (err) => {
  if (err.code === '23505' && err.constraint === 'idx_services_home_address') {
    throw refuse(409, 'home_address_taken', NOT_FREE);
  }
  if (err.code !== '23505' || !/port/.test(err.constraint || '')) throw err;
  throw refuse(409, 'port_has_service', 'this port of the device already has a service');
};

/** The fields of a service with the port of the device settled, for one that is a thing of the home network. */
async function placed(client, organizationId, fields) {
  if (fields.kind === NETWORK) return require('./WholeNetwork').placed(client, organizationId, fields);
  if (!fields.lan_host) {
    if (fields.home_address)
      throw refuse(400, 'invalid_request', 'only a thing of the home network has an address there');
    if (fields.wake) throw refuse(400, 'invalid_request', 'only a thing of the home network is woken');
    return { ...fields, lan_host: null, lan_port: null };
  }
  if (fields.protocol !== 'TCP')
    throw refuse(400, 'invalid_request', 'a thing of the home network is reached over TCP');
  return { ...fields, port: await require('./HomeNetwork').place(client, fields) };
}

function requireFiles({ kind, folder }) {
  if (folder && kind !== 'files_smb') {
    throw refuse(400, 'invalid_folder', 'only shared folders of Windows (SMB) have a folder in their address');
  }
}

async function create(organizationId, asked, grants, { actorId, sight }) {
  return change(organizationId, async (client) => {
    await requireDevice(client, organizationId, asked.node_id, sight, { lock: true });
    const fields = await placed(client, organizationId, asked);
    requireFiles(fields);
    await requireNoDecoy(client, fields);
    if (fields.page) await require('./DoorPages').requireDoor(client, organizationId, fields);
    const label =
      fields.kind === NETWORK
        ? null
        : await ServiceNames.choose(client, organizationId, { ...fields, wanted: fields.dns_label });
    // Counted under the policy lock, which every change of this kind holds.
    const count = await client.query('SELECT COUNT(*)::int AS n FROM services WHERE organization_id = $1', [
      organizationId
    ]);
    if (count.rows[0].n >= MAX_SERVICES) throw refuse(409, 'too_many_services', `at most ${MAX_SERVICES} services`);
    const { rows } = await client
      .query(
        `INSERT INTO services (id, organization_id, node_id, name, description, kind, protocol, port, requestable, created_by,
                               lan_host, lan_port, lan_network, mapped_network, lan_names, dns_label, page, other_origins,
                               home_address, wake, folder)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING *`,
        [
          newId('svc'),
          organizationId,
          fields.node_id,
          fields.name,
          fields.description,
          fields.kind,
          fields.protocol,
          fields.port,
          fields.requestable,
          actorId,
          fields.lan_host,
          fields.lan_port,
          fields.lan_network,
          fields.mapped_network,
          JSON.stringify(fields.lan_names || []),
          label,
          Boolean(fields.page),
          Boolean(fields.page && fields.other_origins),
          Boolean(fields.home_address),
          Boolean(fields.wake),
          fields.folder ?? null
        ]
      )
      .catch(portTaken);
    if (fields.kind === NETWORK) await require('./WholeNetwork').addCarrierRow(client, rows[0].id, fields.node_id);
    for (const grant of grants) {
      await writeGrant(client, rows[0], grant, { actorId, sight });
      await answered(client, organizationId, grant, actorId);
    }
    return rows[0];
  });
}

/** Whether a service is a page of the door after a change. One that becomes another kind of thing is none any more. */
async function settlePage(client, organizationId, before, next, fields) {
  const DoorPages = require('./DoorPages');
  if (fields.kind && fields.kind !== before.kind && fields.page === undefined) next.page &&= /^web/.test(next.kind);
  // One that is a page already stays it: its door may be away for a while.
  const moved = ['kind', 'protocol', 'port', 'lan_port'].some((k) => next[k] !== before[k]);
  if (next.page && (!before.page || moved)) await DoorPages.requireDoor(client, organizationId, next);
  // The key belongs to the program an administrator looked at.
  const same = next.page && before.page && !moved && next.lan_host === before.lan_host;
  return {
    page: Boolean(next.page),
    other_origins: Boolean(next.page && next.other_origins),
    page_keys: same ? before.page_keys : [],
    page_state: same ? before.page_state : null,
    page_seen_key: same ? before.page_seen_key : null
  };
}

/** The keys a program that speaks https may show from now on. */
async function setPageKeys(organizationId, serviceId, keys, { sight }) {
  return change(organizationId, async (client) => {
    const before = await requireService(client, organizationId, serviceId, sight);
    if (!before.page || before.kind !== 'web_secure') {
      throw refuse(409, 'not_a_page', 'only a page whose program speaks https has a key');
    }
    const { rows } = await client.query(
      `UPDATE services SET page_keys = $2, page_state = NULL, page_seen_key = NULL, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [serviceId, keys]
    );
    return { before, after: rows[0] };
  });
}

async function update(organizationId, serviceId, fields, { sight }) {
  return change(organizationId, async (client) => {
    const before = await requireService(client, organizationId, serviceId, sight);
    if (before.kind === NETWORK) return { before, after: await changeNetwork(client, before, fields) };
    if (fields.kind === NETWORK || fields.lan_names) {
      throw refuse(400, 'invalid_request', 'a service of one port does not become a whole network');
    }
    if (!before.lan_host && (fields.lan_host || fields.lan_port)) {
      throw refuse(400, 'invalid_request', 'a program of the device does not become a thing of its network');
    }
    await requireDevice(client, organizationId, before.node_id, sight, { lock: true });
    // What does not move needs no new consent: a service whose device closed its network can still be renamed.
    const stays =
      before.lan_host &&
      before.lan_state !== 'port_in_use' &&
      ['lan_host', 'lan_port', 'port', 'protocol'].every((k) => fields[k] === undefined || fields[k] === before[k]);
    const moved = () =>
      placed(client, organizationId, {
        ...before,
        ...fields,
        // The device said that something of its own holds the port, so saving again gives another one.
        ...(before.lan_state === 'port_in_use' && !fields.port ? { port: null, not_port: before.port } : {})
      });
    const next = stays ? { ...before, ...fields } : await moved();
    if (fields.folder === undefined && next.kind !== 'files_smb') next.folder = null;
    requireFiles(next);
    await requireNoDecoy(client, next);
    await require('./Passes').requireStillFit(client, next);
    // A new name in the console leaves the one people type alone, unless it is changed too.
    if (fields.dns_label !== undefined && fields.dns_label !== before.dns_label) {
      next.dns_label = await ServiceNames.choose(client, organizationId, {
        ...next,
        wanted: fields.dns_label,
        exceptId: serviceId
      });
    }
    const page = await settlePage(client, organizationId, before, next, fields);
    const { rows } = await client
      .query(
        `UPDATE services SET name = $2, description = $3, kind = $4, protocol = $5, port = $6, requestable = $7,
                lan_state = CASE WHEN lan_host IS NOT DISTINCT FROM $8 AND lan_port IS NOT DISTINCT FROM $9 AND port = $6
                                 THEN lan_state END,
                lan_wakes = lan_wakes AND lan_host IS NOT DISTINCT FROM $8 AND port = $6 AND wake = $17,
                lan_host = $8, lan_port = $9, dns_label = $10, page = $11, other_origins = $12, page_keys = $13,
                page_state = $14, page_seen_key = $15, home_address = $16, wake = $17, folder = $18, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [
          serviceId,
          next.name,
          next.description,
          next.kind,
          next.protocol,
          next.port,
          next.requestable,
          next.lan_host,
          next.lan_port,
          next.dns_label,
          page.page,
          page.other_origins,
          page.page_keys,
          page.page_state,
          page.page_seen_key,
          next.home_address,
          next.wake,
          next.folder
        ]
      )
      .catch(portTaken);
    if (!next.requestable) await dropRequests(client, serviceId);
    return { before, after: rows[0] };
  });
}

const dropRequests = (client, serviceId) =>
  client.query("DELETE FROM service_requests WHERE service_id = $1 AND status = 'pending'", [serviceId]);

/** A home keeps its network and its range for good; what it is called, and what is called what in it, can change. */
async function changeNetwork(client, before, fields) {
  const WholeNetwork = require('./WholeNetwork');
  const fixed = ['kind', 'protocol', 'port', 'lan_host', 'lan_port', 'lan_network', 'dns_label', 'home_address'];
  if (fixed.some((k) => fields[k] !== undefined && fields[k] !== before[k])) {
    throw refuse(400, 'invalid_request', 'a whole network stays what it is: remove it and add another');
  }
  const next = { ...before, ...fields };
  if (next.name !== before.name) {
    await WholeNetwork.requireOwnName(client, before.organization_id, next.name, before.id);
  }
  if (fields.lan_names) next.lan_names = WholeNetwork.parseNames(fields.lan_names, before.lan_network);
  const { rows } = await client.query(
    `UPDATE services SET name = $2, description = $3, requestable = $4, lan_names = $5, updated_at = NOW()
      WHERE id = $1 RETURNING *`,
    [before.id, next.name, next.description, next.requestable, JSON.stringify(next.lan_names)]
  );
  if (!next.requestable) await dropRequests(client, before.id);
  return rows[0];
}

/** Another device of the same home may carry its network, or no longer. */
async function changeCarrier(organizationId, serviceId, nodeId, { add, sight }) {
  const WholeNetwork = require('./WholeNetwork');
  return change(organizationId, async (client) => {
    const service = await requireService(client, organizationId, serviceId, sight);
    await requireDevice(client, organizationId, nodeId, sight, { lock: add });
    await (add ? WholeNetwork.addCarrier : WholeNetwork.removeCarrier)(client, service, nodeId);
    return service;
  });
}

async function remove(organizationId, serviceId, { sight }) {
  return change(organizationId, async (client) => {
    const service = await requireService(client, organizationId, serviceId, sight);
    await client.query('DELETE FROM services WHERE id = $1', [serviceId]);
    return service;
  });
}

/** The ids of the services that the caller may know of. */
async function visibleOf(organizationId, sight) {
  const { rows } = await getPgPool().query(
    `SELECT s.id FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.organization_id = $1 AND NOT ${hiddenNode('n', '$2')}`,
    [organizationId, sight]
  );
  return new Set(rows.map((s) => s.id));
}

/** Hours as they are told (ADR 0091), in place of the columns that hold them. */
const withHours = ({ hours_days: days, hours_from: from, hours_to: to, time_zone, ...grant }) => ({
  ...grant,
  hours: days && { days, from: from.slice(0, 5), to: to.slice(0, 5), time_zone }
});

/** Whether the database, whose clock decides, knows all these time zones by their names. */
async function knowsZones(names) {
  if (names.length === 0) return true;
  const { rowCount } = await getPgPool().query('SELECT 1 FROM pg_timezone_names WHERE name = ANY($1)', [names]);
  return rowCount === names.length;
}

/**
 * Let somebody in, or give who is already in another end and other hours. With forSpace it is because of a file space:
 * marked, so that it ends with the space (FileSpaces.settleAccess), and only if nobody let the person in meanwhile; then the
 * answer is undefined.
 */
async function writeGrant(client, service, wanted, { actorId, sight }) {
  const { subject, id, minutes, hours, forSpace = false } = wanted;
  if (subject === 'device') {
    await requireDevice(client, service.organization_id, id, sight);
    if (id === service.node_id) throw refuse(400, 'own_device', 'the device of the service needs no access to it');
  }
  if (subject === 'user' && !(await require('./DevicePersonService').isMember(service.organization_id, id, client))) {
    throw refuse(404, 'no_such_person', 'no such person in the organisation');
  }
  if (subject === 'group') await AccessGroups.requireGroup(client, service.organization_id, id);
  const { rows } = await client.query(
    `INSERT INTO service_grants (id, service_id, subject, user_id, node_id, expires_at, created_by, group_id, group_organization_id,
                                 hours_days, hours_from, hours_to, time_zone, outside_hours, closes_at)
     SELECT $1, $2, $3, $4, $5, NOW() + $6::int * INTERVAL '1 minute', $7, $8, $9, $10::smallint[], $11::time, $12::time, $13,
            service_hours_outside($10, $11, $12, $13, at), service_hours_closes($10, $11, $12, $13, at)
       FROM (SELECT clock_timestamp() AS at) now
     ON CONFLICT (service_id, subject, user_id, node_id, group_id)
     ${
       forSpace
         ? 'DO NOTHING'
         : `DO UPDATE SET expires_at = EXCLUDED.expires_at, created_by = EXCLUDED.created_by,
              hours_days = EXCLUDED.hours_days, hours_from = EXCLUDED.hours_from, hours_to = EXCLUDED.hours_to,
              time_zone = EXCLUDED.time_zone, outside_hours = EXCLUDED.outside_hours, closes_at = EXCLUDED.closes_at`
     }
     RETURNING *`,
    [
      newId('sgr'),
      service.id,
      subject,
      subject === 'user' ? id : null,
      subject === 'device' ? id : null,
      minutes,
      actorId,
      subject === 'group' ? id : null,
      subject === 'group' ? service.organization_id : null,
      hours?.days,
      hours?.from,
      hours?.to,
      hours?.time_zone
    ]
  );
  if (subject === 'group') await AccessGroups.refuseWithSpaces(client, service.id);
  if (forSpace && rows[0]) await client.query('INSERT INTO space_grants VALUES ($1)', [rows[0].id]);
  if (!forSpace && subject === 'user') {
    // Given by hand, it is no longer the space's, and no longer kept from the person either.
    await client.query('DELETE FROM space_grants WHERE grant_id = $1', [rows[0].id]);
    await client.query('DELETE FROM space_grants_refused WHERE service_id = $1 AND user_id = $2', [service.id, id]);
  }
  const count = await client.query('SELECT COUNT(*)::int AS n FROM service_grants WHERE service_id = $1', [service.id]);
  if (count.rows[0].n > MAX_GRANTS) throw refuse(409, 'too_many_grants', `at most ${MAX_GRANTS} for one service`);
  return rows[0];
}

/** An access may answer what the person asked for in their own words (OpenRequests). */
async function answered(client, organizationId, { answers, id: userId }, by) {
  if (!answers) return;
  await require('./OpenRequests').close(organizationId, { id: answers, userId, status: 'approved', by }, client);
}

/** Lets several in at once: all of them, or nobody where one of them cannot be. */
async function grantAll(organizationId, serviceId, list, actor) {
  return change(organizationId, async (client) => {
    const service = await requireService(client, organizationId, serviceId, actor.sight);
    const grants = [];
    for (const [at, wanted] of list.entries()) {
      grants.push(
        await writeGrant(client, service, wanted, actor).catch((err) => {
          throw list.length > 1 ? Object.assign(err, { at }) : err;
        })
      );
      if (wanted.subject === 'user') {
        // Whoever has just been let in is not waiting any more, and an earlier no is not what they read afterwards.
        await settle(client, service.id, wanted.id, 'approved', actor.actorId);
        await client.query(
          "DELETE FROM service_requests WHERE service_id = $1 AND user_id = $2 AND status = 'denied'",
          [service.id, wanted.id]
        );
      }
      await answered(client, organizationId, wanted, actor.actorId);
    }
    return { service, grants };
  });
}

async function grant(organizationId, serviceId, wanted, actor) {
  const { service, grants } = await grantAll(organizationId, serviceId, [wanted], actor);
  return { service, grant: grants[0] };
}

/** Taken away by hand from somebody, no file space gives it back. */
async function withdraw(organizationId, serviceId, grantId, { sight }, { byHand = true } = {}) {
  return change(
    organizationId,
    async (client) => {
      const service = await requireService(client, organizationId, serviceId, sight);
      // The access of a device that the caller may not know of is not listed, and answers like one that is not there.
      const { rows } = await client.query(
        `DELETE FROM service_grants g WHERE g.id = $1 AND g.service_id = $2
            AND NOT EXISTS (SELECT 1 FROM nodes n WHERE n.id = g.node_id AND ${hiddenNode('n', '$3')})
         RETURNING *`,
        [grantId, serviceId, sight]
      );
      if (rows.length === 0) throw refuse(404, 'no_such_access', 'no such access');
      if (byHand && rows[0].user_id) {
        await client.query(
          `INSERT INTO space_grants_refused (service_id, user_id)
         SELECT DISTINCT service_id, $2::varchar FROM space_providers WHERE service_id = $1 ON CONFLICT DO NOTHING`,
          [serviceId, rows[0].user_id]
        );
      }
      return { service, grant: rows[0], still: await AccessGroups.stillLetIn(client, serviceId, rows[0]) };
    },
    { judged: byHand }
  );
}

const settle = (client, serviceId, userId, status, actorId) =>
  client.query(
    `UPDATE service_requests SET status = $3, decided_by = $4, decided_at = NOW()
      WHERE service_id = $1 AND user_id = $2 AND status = 'pending'`,
    [serviceId, userId, status, actorId]
  );

/** Whether a thing is woken when somebody opens it: 'unable' where its device cannot, 'unknown' until that has seen it on. */
function wakeState({ wake, lan_wakes: knows, device_capabilities: capabilities }) {
  if (!wake) return 'off';
  if (!(capabilities || []).includes(require('./HomeNetwork').WAKE_CAPABILITY)) return 'unable';
  return knows ? 'ready' : 'unknown';
}

/** Every service of the organisation with who may use it and who asks, for the people who run the network. */
async function list(organizationId, { sight }) {
  const pool = getPgPool();
  const services = await pool.query(
    `SELECT s.id, s.node_id, s.name, s.description, s.kind, s.protocol, s.port, s.requestable, s.created_at,
            s.lan_host, s.lan_port, s.lan_network, s.mapped_network, s.lan_names, s.dns_label, s.home_address, s.wake,
            s.lan_wakes, s.folder,
            s.page, s.other_origins, s.page_keys, s.page_state, s.page_seen_key, s.mesh_address, o.door_node_id,
            n.node_capabilities AS device_capabilities, n.lan_networks AS device_networks, o.search_domain, o.slug AS org_slug,
            CASE WHEN s.lan_host IS NOT NULL AND n.lan_networks = '{}' THEN 'not_offered' ELSE s.lan_state END AS lan_state,
            n.name AS device_name, n.overlay_ipv4 AS address, n.is_quarantined AS device_blocked
       FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
      WHERE s.organization_id = $1 AND NOT ${hiddenNode('n', '$2')}
      ORDER BY LOWER(s.name), s.id`,
    [organizationId, sight]
  );
  const ids = services.rows.map((s) => s.id);
  const grants = await pool.query(
    `SELECT g.id, g.service_id, g.subject, g.user_id, g.node_id, g.expires_at, u.username, n.name AS device_name,
            g.group_id, c.name AS group_name, c.follows AS group_follows, g.hours_days, g.hours_from, g.hours_to, g.time_zone, g.outside_hours
       FROM service_grants g LEFT JOIN users u ON u.id = g.user_id LEFT JOIN nodes n ON n.id = g.node_id
       LEFT JOIN access_groups c ON c.id = g.group_id
      WHERE g.service_id = ANY($1) AND (n.id IS NULL OR NOT ${hiddenNode('n', '$2')})
      ORDER BY g.subject <> 'everyone', g.subject <> 'group', LOWER(COALESCE(c.name, u.username, n.name)), g.id`,
    [ids, sight]
  );
  const requests = await pool.query(
    `SELECT r.id, r.service_id, r.user_id, r.minutes, r.reason, r.created_at, u.username
       FROM service_requests r JOIN users u ON u.id = r.user_id
      WHERE r.service_id = ANY($1) AND r.status = 'pending' ORDER BY r.created_at, r.id`,
    [ids]
  );
  const reach = await reachOf(organizationId, services.rows, {
    sight,
    groups: grants.rows.map((g) => g.group_id)
  });
  const homes = await homesOf(services.rows, sight);
  // The devices to update, without those that the caller may not know of.
  const { rows: secret } = await pool.query(
    `SELECT COALESCE(n.name, n.id) AS name FROM nodes n
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${hiddenNode('n', '$2')}`,
    [organizationId, sight]
  );
  const known = (names) => names.filter((name) => !secret.some((n) => n.name === name));
  const outdated = known(await ServiceNames.waitingFor(organizationId));
  const notHome = known(await ServiceNames.waitingFor(organizationId, ServiceNames.HOME_CAPABILITY));
  const signed = await require('./SignedDeviceList').homesOnList(organizationId, sight);
  const troubles = await require('./ServiceCheck').toldAbout(ids);
  return services.rows.map(({ lan_network, mapped_network, lan_names, search_domain, org_slug, ...row }) => {
    const { page, other_origins, page_keys, page_state, page_seen_key, mesh_address, door_node_id, ...rest } = row;
    const { device_capabilities, device_networks, wake, lan_wakes, ...service } = rest;
    return {
      ...service,
      ...(service.lan_host && { wake: wakeState({ wake, lan_wakes, device_capabilities }) }),
      ...(page && {
        page: {
          open: require('./DoorPages').isOpen(row, { search_domain, org_slug }),
          state: page_state,
          keys: page_keys,
          seen_key: page_seen_key,
          other_origins
        }
      }),
      ...(service.dns_label && {
        host: ServiceNames.fullName(service.dns_label, { search_domain, org_slug }),
        outdated
      }),
      ...(service.home_address && { home_address_waits: notHome }),
      ...(signed && service.lan_host && !signed.has(service) && { sign_again: { waits: known(signed.waits) } }),
      ...(lan_network && { lan_network, mapped_network, lan_names, carriers: homes.get(service.id) || [] }),
      access: grants.rows
        .filter((g) => g.service_id === service.id)
        .map(({ service_id, ...g }) => ({ ...withHours(g), ...reach(service, g) })),
      troubles: troubles.filter((c) => c.service_id === service.id).map(({ service_id, ...c }) => c),
      requests: requests.rows
        .filter((r) => r.service_id === service.id)
        .map(({ service_id, ...r }) => ({
          ...r,
          devices: reach(service, { subject: 'user', user_id: r.user_id }).devices
        }))
    };
  });
}

/** The devices of each home that can carry its network, and whether each of them could right now. */
async function homesOf(services, sight) {
  const WholeNetwork = require('./WholeNetwork');
  const homes = new Map(services.filter((s) => s.lan_network).map((s) => [s.id, []]));
  if (homes.size === 0) return homes;
  const { rows } = await getPgPool().query(
    `SELECT c.service_id, n.id, n.name, n.last_heartbeat, n.is_quarantined, n.lan_whole, n.lan_networks, n.node_capabilities,
            n.id = s.node_id OR COALESCE(same_home(n.endpoints, now_there.endpoints), FALSE) AS beside
       FROM service_carriers c JOIN nodes n ON n.id = c.node_id
       JOIN services s ON s.id = c.service_id JOIN nodes now_there ON now_there.id = s.node_id
      WHERE c.service_id = ANY($1) AND NOT ${hiddenNode('n', '$2')} ORDER BY c.created_at, n.id`,
    [[...homes.keys()], sight]
  );
  const heard = await WholeNetwork.lastHeard(rows);
  for (const n of rows) {
    const service = services.find((s) => s.id === n.service_id);
    homes.get(n.service_id).push({
      node_id: n.id,
      name: n.name,
      active: n.id === service.node_id,
      // Only a device at the public address of the one that carries the network takes over from it.
      beside: n.beside,
      offers: WholeNetwork.offers(n, service.lan_network),
      online: !n.is_quarantined && Date.now() - heard.get(n.id) < WholeNetwork.GONE_AFTER_MS
    });
  }
  return homes;
}

/**
 * What an access comes to, for somebody who wonders why it does not work: how many devices it is for, how many get
 * through, and what keeps the others out. Outside its hours none does.
 */
async function reachOf(organizationId, services, { sight = EVERYTHING, groups = [] } = {}) {
  const pool = getPgPool();
  const AclEngine = require('./AclEngine');
  const stored = (await AclEngine.listRules(organizationId)).filter((r) => !r.service_id && !r.pass);
  const connected = await require('./AclImpact').connectedCompartments();
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const nodes = await pool.query(
    `SELECT id, overlay_ipv4 AS address, is_quarantined,
            COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, '${DEFAULT_ORG}')) AS compartment,
            name, device_kind, gateway_node_id, node_capabilities, pass_ends_at, ${hiddenNode('nodes', '$2')} AS hidden
       FROM nodes WHERE COALESCE(organization_id, '${DEFAULT_ORG}') = $1 AND overlay_ipv4 IS NOT NULL`,
    [organizationId, sight]
  );
  const members = await AccessGroups.devicesOf(organizationId, [...new Set(groups.filter(Boolean))], pool);
  // Closed to every list for as long as it is the entrance (blocksOf).
  const entrance = (await require('./Links').given(organizationId))?.id;
  const hosts = new Map(nodes.rows.map((n) => [n.id, n]));
  const carriers = new Map();
  const served = await require('./ProfileGatewayService').resolver(organizationId);
  // A store app leaves it to its gateway to know what a whole network is (ADR 0061).
  const runs = (device) => (device.device_kind === 'profile' ? hosts.get(served.of(device.gateway_node_id)) : device);
  const knowsHomes = (node) => (node?.node_capabilities || []).includes(require('./WholeNetwork').CAPABILITY);
  const homes = services.filter((s) => s.lan_network).map((s) => s.id);
  if (homes.length > 0) {
    const { rows } = await pool.query('SELECT service_id, node_id FROM service_carriers WHERE service_id = ANY($1)', [
      homes
    ]);
    for (const c of rows) carriers.set(c.service_id, [...(carriers.get(c.service_id) || []), c.node_id]);
  }
  const drops = new Map(
    services.map((s) => [
      s.id,
      s.lan_network
        ? networkDrop(stored, s, (carriers.get(s.id) || []).map((id) => hosts.get(id)?.address).filter(Boolean))
        : dropFor(stored, { destination_cidr: `${s.address}/32`, protocol: s.protocol, port_start: s.port })
    ])
  );
  const stands = {
    everyone: (n) => !n.pass_ends_at,
    user: (n, g) => people.get(n.id)?.person_id === g.user_id,
    device: (n, g) => n.id === g.node_id,
    group: (n, g) => members.get(g.group_id).nodes.has(n.id)
  };
  // A device the caller may not know of is neither counted nor named, whomever the access is for.
  const shown = nodes.rows.filter((n) => !n.hidden);
  const nameOf = (runner, device) => (runner && shown.includes(runner) ? runner : device).name;
  return (service, entry) => {
    const host = hosts.get(service.node_id);
    const devices = shown.filter((n) => n.id !== service.node_id && stands[entry.subject](n, entry));
    const kept = { rule: null, subnet: false };
    const outdated = new Set();
    let open = 0;
    for (const device of devices) {
      const rule = drops.get(service.id)(device.address);
      if (rule) kept.rule = kept.rule || { id: rule.id, description: rule.description };
      else if (!host || !connected(host.compartment, device.compartment)) kept.subnet = true;
      else if (entry.outside_hours || device.is_quarantined || host.is_quarantined) continue;
      else if (entrance && [device.id, host.id].includes(entrance)) continue;
      else if (homes.includes(service.id) && !knowsHomes(runs(device))) outdated.add(nameOf(runs(device), device));
      else open++;
    }
    return {
      devices: devices.length,
      devices_open: open,
      kept_out_by_rule: kept.rule,
      other_subnet: kept.subnet,
      ...(homes.includes(service.id) && { outdated: [...outdated].sort() })
    };
  };
}

/**
 * What one person may use, and what they may ask for. Where a service is comes only with the access: the rest is a
 * name and a description.
 */
async function listFor(organizationId, userId, isAdministrator) {
  const pool = getPgPool();
  const { meshNameOf } = require('./NetmapService');
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const own = [...people].filter(([, p]) => p.person_id === userId).map(([id]) => id);
  const { rows } = await pool.query(
    `SELECT s.id, s.name, s.description, s.kind, s.protocol, s.port, s.requestable, s.lan_host, s.lan_port, s.mesh_address,
            s.page, o.door_node_id, n.node_capabilities AS device_capabilities, n.lan_networks AS device_networks,
            s.lan_network, s.mapped_network, s.lan_names, s.dns_label, s.wake, s.lan_wakes, s.folder,
            s.node_id, n.name AS device_name, n.dns_name, n.device_kind, n.overlay_ipv4 AS address, n.is_quarantined,
            o.search_domain, o.slug AS org_slug,
            ${hiddenNode('n')} AS is_hidden,
            BOOL_OR(g.id IS NOT NULL) AS granted, BOOL_OR(g.id IS NOT NULL AND g.expires_at IS NULL) AS endless,
            JSON_AGG(g ORDER BY g.hours_from, g.id) FILTER (WHERE g.id IS NOT NULL) AS ways, MAX(g.expires_at) AS expires_at,
            BOOL_AND(EXISTS (SELECT 1 FROM space_grants m WHERE m.grant_id = g.id)) AS by_space,
            ARRAY(SELECT p.id FROM space_providers p WHERE p.service_id = s.id) AS file_servers,
            (SELECT r.status FROM service_requests r WHERE r.service_id = s.id AND r.user_id = $2
              ORDER BY r.created_at DESC, r.id LIMIT 1) AS request
       FROM services s
       JOIN nodes n ON n.id = s.node_id
       JOIN organizations o ON o.id = s.organization_id
       LEFT JOIN service_admissions_all g ON g.service_id = s.id
        AND (g.subject = 'everyone' OR g.user_id = $2 OR g.node_id = ANY($3))
      WHERE s.organization_id = $1
      GROUP BY s.id, n.id, o.id
      ORDER BY LOWER(s.name), s.id`,
    [organizationId, userId, own]
  );
  const reach = await reachOf(organizationId, rows);
  const named = (await ServiceNames.waitingFor(organizationId)).length === 0;
  const openedAs = await ServiceNames.openedAs(organizationId, own);
  const by = (ways, subject) => ways.some((w) => w.subject === subject);
  // Whether one of the person's devices gets through by these ways in. With no known device of theirs, an access for
  // everybody is all there is to go by.
  const available = (s, ways) => {
    const covered = by(ways, 'user') || by(ways, 'everyone') ? own : ways.map((w) => w.node_id);
    if (by(ways, 'everyone') && own.length === 0) return !s.is_quarantined;
    return covered.some((id) => reach(s, { subject: 'device', node_id: id }).devices_open > 0);
  };
  /** Whether it opens now, and the hours to tell: none when a way in has none, unless it is only the hours that close it. */
  const nowAndWhen = (s) => {
    const ways = s.ways.map(withHours);
    const open = ways.filter((w) => !w.outside_hours);
    if (available(s, open)) return { available: true, ...(ways.every((w) => w.hours) && { hours: open[0].hours }) };
    const waits = ways.find((w) => w.outside_hours && available(s, [w]));
    if (waits) return { available: false, reason: 'hours', hours: waits.hours };
    return { available: false, ...(ways.every((w) => w.hours) && { hours: (open[0] || ways[0]).hours }) };
  };
  return {
    devices: own.length,
    services: rows
      .filter((s) => s.granted || (s.requestable && !s.is_hidden))
      .map((s) => {
        const known = { id: s.id, name: s.name, description: s.description, kind: s.kind, granted: s.granted };
        if (!s.granted) {
          return {
            ...known,
            asked: s.request === 'pending',
            ...(s.request === 'denied' && { refused: true }),
            // Asking lets them in there and then (ask), and the page says so before they do.
            ...(isAdministrator && { at_once: true })
          };
        }
        const { direct, ...opened } = openedAs(s);
        return {
          ...known,
          protocol: s.protocol,
          ...(named ? opened : { port: s.port }),
          device_name: s.device_name,
          // What answers is something beside the device, not a program on it.
          at_home: Boolean(s.lan_host),
          ...(s.folder && { folder: s.folder }),
          ...(wakeState(s) === 'ready' && { wakes: true }),
          ...(s.lan_network && { home: homeFor(s) }),
          host:
            (named && !direct && ServiceNames.fullName(s.dns_label, s)) ||
            meshNameOf({ ...s, name: s.device_name }) ||
            s.address,
          address: s.address,
          ...nowAndWhen(s),
          // A person's access opens the devices known to be theirs, and nothing when none is.
          needs_device: by(s.ways, 'user') && !by(s.ways, 'everyone') && own.length === 0,
          expires_at: s.endless ? null : s.expires_at,
          // It came with a space on these file servers and is only the way there (ADR 0071).
          ...(s.by_space && { for_spaces: s.file_servers })
        };
      })
  };
}

/** A home as a person who may use it sees it: where its addresses are in the mesh, and what has a name. */
function homeFor(service) {
  const { mapped } = require('./WholeNetwork');
  const { slugLabel, effectiveSearchDomain } = require('../utils/meshNames');
  const suffix = `${slugLabel(service.name)}.${effectiveSearchDomain(service.search_domain, service.org_slug)}`;
  return {
    network: service.lan_network,
    mapped: service.mapped_network,
    things: service.lan_names.map(({ name, host }) => ({
      name,
      host: `${name}.${suffix}`,
      home_address: host,
      address: mapped(service, host)
    }))
  };
}

/**
 * Ask for a service. One that cannot be asked for answers like one that is not there. An administrator waits for
 * nobody, as with a file space: they are let in for the time they chose, and no request is written.
 */
async function ask(organizationId, serviceId, { userId, isAdministrator, minutes, reason }) {
  return change(
    organizationId,
    async (client) => {
      // Only what everybody may know of can be asked for.
      const service = await requireService(client, organizationId, serviceId, NONE);
      if (!service.requestable) throw refuse(404, 'no_such_service', 'no such service');
      if (isAdministrator) {
        const wanted = { subject: 'user', id: userId, minutes };
        const grant = await writeGrant(client, service, wanted, { actorId: userId, sight: NONE });
        await settle(client, service.id, userId, 'approved', userId);
        return { service, grant };
      }
      await client.query("SELECT pg_advisory_xact_lock(hashtext('service-requests'), hashtext($1))", [userId]);
      const { rows: asked } = await client.query(
        `SELECT service_id, status FROM service_requests
          WHERE user_id = $1 AND (status = 'pending' OR created_at > NOW() - INTERVAL '1 day')`,
        [userId]
      );
      const waiting = asked.filter((r) => r.status === 'pending');
      if (waiting.some((r) => r.service_id === serviceId)) {
        throw refuse(409, 'already_asked', 'you have already asked for this service');
      }
      if (waiting.length >= MAX_PENDING_PER_PERSON || asked.length >= MAX_ASKED_A_DAY) {
        throw refuse(429, 'too_many_requests', 'too many requests; wait for an answer, or until tomorrow');
      }
      const { rows } = await client.query(
        `INSERT INTO service_requests (id, service_id, user_id, minutes, reason)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [newId('srq'), serviceId, userId, minutes, reason]
      );
      return { service, request: rows[0] };
    },
    { opensOrCloses: isAdministrator }
  );
}

/** One's own waiting request, and nobody else's: it is found by who asks to take it back. */
async function takeBack(organizationId, serviceId, userId) {
  const { rows } = await getPgPool().query(
    `UPDATE service_requests r SET status = 'withdrawn', decided_at = NOW() FROM services s
      WHERE s.id = r.service_id AND s.organization_id = $1 AND s.id = $2 AND r.user_id = $3 AND r.status = 'pending'
      RETURNING r.id, s.name`,
    [organizationId, serviceId, userId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_request', 'no such request is waiting');
  return { service: { id: serviceId, name: rows[0].name }, request: rows[0] };
}

/** Answer a request. Approving gives the time asked for, or `minutes`, and the hours if there are any. */
async function decide(organizationId, requestId, { approve, minutes, hours }, actor) {
  return change(
    organizationId,
    async (client) => {
      const { rows } = await client.query(
        `SELECT r.* FROM service_requests r JOIN services s ON s.id = r.service_id
          WHERE r.id = $1 AND s.organization_id = $2 AND r.status = 'pending' FOR UPDATE OF r`,
        [requestId, organizationId]
      );
      const request = rows[0];
      if (!request) throw refuse(404, 'no_such_request', 'no such request is waiting');
      const service = await requireService(client, organizationId, request.service_id, actor.sight);
      let granted = null;
      if (approve) {
        const wanted = { subject: 'user', id: request.user_id, minutes: minutes ?? request.minutes, hours };
        granted = await writeGrant(client, service, wanted, actor);
      }
      await settle(client, service.id, request.user_id, approve ? 'approved' : 'denied', actor.actorId);
      return { service, request, grant: granted };
    },
    { opensOrCloses: approve }
  );
}

/**
 * End what has reached its time. Every instance runs it: removing rows is safe to do twice, and an access that
 * outlives its end because no instance leads would be worse than an idle query.
 */
async function endExpired() {
  const ended = await retryDeadlock(async () => {
    const client = await getPgPool().connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        // Only what an administrator gave has an end. An open space of the person must not give it back without one.
        `WITH gone AS (DELETE FROM service_grants WHERE expires_at <= NOW() RETURNING *),
         kept_out AS (
           INSERT INTO space_grants_refused (service_id, user_id)
           SELECT DISTINCT gone.service_id, gone.user_id
             FROM gone JOIN space_providers p ON p.service_id = gone.service_id
             JOIN spaces o ON o.provider_id = p.id AND o.user_id = gone.user_id AND o.status = 'open'
           ON CONFLICT DO NOTHING)
         SELECT gone.*, s.name, s.organization_id, n.pass_ends_at IS NOT NULL AS of_a_pass
           FROM gone JOIN services s ON s.id = gone.service_id LEFT JOIN nodes n ON n.id = gone.node_id`
      );
      if (rows.length > 0) await require('./AclEngine').bumpEpoch('acl', client);
      await client.query('COMMIT');
      return rows;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
  const { logAuditEvent } = require('../utils/audit');
  // A pass ends as one thing, and says so itself (Passes.endExpired).
  for (const g of ended.filter((e) => !e.of_a_pass)) {
    await logAuditEvent({
      eventType: 'SERVICE_ACCESS_ENDED',
      organizationId: g.organization_id,
      targetId: g.service_id,
      targetType: 'service',
      message: `Access to the service ${g.name} ended at its time`,
      metadata: { subject: g.subject, user_id: g.user_id, node_id: g.node_id, expires_at: g.expires_at }
    });
  }
  return ended.length;
}

/**
 * Close what is outside its hours now, open what is inside again, and say when it closes next (ADR 0091). Every instance runs
 * it, as endExpired: only what is wrong by the clock of the database is written, wherever that clock stood before.
 */
async function keepHours() {
  const now = (what) => `service_hours_${what}(hours_days, hours_from, hours_to, time_zone, at)`;
  // One moment for both, or an hour that ends in between would leave an open entry without its end.
  const wrong = `(SELECT id, ${now('outside')} AS outside, ${now('closes')} AS closes, outside_hours, closes_at
                    FROM service_grants, (SELECT clock_timestamp() AS at) now WHERE hours_days IS NOT NULL) w
                  WHERE (w.outside, w.closes) IS DISTINCT FROM (w.outside_hours, w.closes_at)`;
  // Looked at first: an UPDATE that finds nothing still runs the triggers of the table.
  const { rowCount: any } = await getPgPool().query(`SELECT 1 FROM ${wrong} LIMIT 1`);
  if (any === 0) return 0;
  return retryDeadlock(() =>
    transaction(async (client) => {
      // The rows first, and then the clock: whoever waited here for another instance would judge by the moment before.
      await client.query('SELECT 1 FROM service_grants WHERE hours_days IS NOT NULL ORDER BY id FOR UPDATE');
      const { rowCount } = await client.query(
        `UPDATE service_grants g SET outside_hours = found.outside, closes_at = found.closes
           FROM (SELECT w.* FROM ${wrong}) found WHERE g.id = found.id`
      );
      if (rowCount > 0) await require('./AclEngine').bumpEpoch('acl', client);
      return rowCount;
    })
  );
}

/** Every instance runs it, as endExpired: a home without a device that answers cannot wait for a leader. */
async function takeOver() {
  const { logAuditEvent } = require('../utils/audit');
  for (const move of await require('./WholeNetwork').takeOver()) {
    await logAuditEvent({
      eventType: 'HOME_NETWORK_TAKEN_OVER',
      organizationId: move.organization_id,
      targetId: move.service_id,
      targetType: 'service',
      message: `${move.node_name} carries the home network ${move.name} now, instead of ${move.from}`,
      metadata: { from: move.carrier, to: move.id }
    });
  }
}

let timer = null;

function startSweeper(intervalMs = 5000) {
  if (timer) return;
  let running = false;
  timer = setInterval(async () => {
    // On a slow database the next look waits for this one, and does not take more connections.
    if (running) return;
    running = true;
    // First, so that a pass goes whole: with its grants gone alone it would reach nothing, and still be there.
    await require('./Passes')
      .endExpired()
      .catch((err) => logger.warn(`[SERVICES] ending passes failed: ${err.message}`));
    await endExpired().catch((err) => logger.warn(`[SERVICES] ending expired access failed: ${err.message}`));
    await keepHours().catch((err) => logger.warn(`[SERVICES] keeping the hours of access failed: ${err.message}`));
    await require('./ServiceCheck')
      .forget()
      .catch((err) => logger.warn(`[SERVICES] forgetting old checks failed: ${err.message}`));
    // After a stop of the server every device looks gone until it has reported again: the first one to do so would take
    // the networks of all others.
    if (steadyMs() > require('./WholeNetwork').GONE_AFTER_MS) {
      await takeOver().catch((err) => logger.warn(`[SERVICES] looking after home networks failed: ${err.message}`));
    }
    // Last: with links it asks the DNS, and one that does not answer would hold up the others.
    await require('./Links')
      .endExpired()
      .catch((err) => logger.warn(`[SERVICES] ending links failed: ${err.message}`));
    running = false;
  }, intervalMs);
  timer.unref();
}

function stopSweeper() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  change,
  changeTogether,
  KINDS,
  NETWORK,
  SCREEN_PORT,
  changeCarrier,
  MIN_MINUTES,
  MAX_MINUTES,
  MAX_REQUEST_MINUTES,
  MAX_GRANTS,
  blocksOf,
  screenOf,
  admit,
  dropFor,
  create,
  update,
  setPageKeys,
  requireService,
  visibleOf,
  remove,
  grant,
  grantAll,
  withdraw,
  list,
  listFor,
  // For the way of one person (ServiceWay).
  reachOf,
  wakeState,
  withHours,
  ask,
  takeBack,
  decide,
  endExpired,
  withHours,
  knowsZones,
  keepHours,
  startSweeper,
  stopSweeper
};
