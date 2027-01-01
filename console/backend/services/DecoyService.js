/**
 * Decoys (ADR 0055): ports of a device that nobody has a reason to use. The device answers there without a program
 * behind it, and says who tried (pkg/dataplane/decoy.go).
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { hiddenNode } = require('./HiddenGroups');

const DEFAULT_ORG = 'org-default';
/** What a node that can hold decoys reports at registration. */
const CAPABILITY = 'decoy-v1';
/** The port each kind stands on; `other` has none of its own. */
const PORT_OF = { files: 445, desktop: 3389, ssh: 22, database: 5432, web: 8080, other: null };
const MAX_PER_DEVICE = 16; // the node refuses more
/** How long it is remembered that a device tried a decoy. */
const KEEP_DAYS = 90;
const MAX_LISTED = 200;
const MAX_ALARMS = 20;
// Linux takes the near end of its own connections from here up, and a decoy would swallow the answers to them.
const FIRST_PASSING_PORT = 32768;

const newId = (prefix) => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

const visible = (alias, param) => `NOT ${hiddenNode(alias, param)}`;

async function transaction(work) {
  return retryDeadlock(async () => {
    const client = await getPgPool().connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

const moveVersion = (client) => require('./AclEngine').bumpEpoch('acl', client);
const { shown } = require('../utils/products');

/** The decoy ports for the network map of a node, or none for one that cannot hold them. */
async function portsOf(node) {
  if (!isPostgres() || !Array.isArray(node.node_capabilities) || !node.node_capabilities.includes(CAPABILITY))
    return [];
  const { rows } = await getPgPool().query('SELECT port FROM decoys WHERE node_id = $1 ORDER BY port', [node.id]);
  return rows.map((r) => r.port);
}

/**
 * What a node may open besides its policy: the decoys of the devices it can already reach in some way.
 *
 * Every node drops what its own policy does not allow before sending it, so on a network with rules an attempt on a
 * decoy would never leave the device that makes it and nobody would hear of it. The rule is on the sender's side
 * alone: the device with the decoy lets nobody in, and its answer needs no rule. It adds no device to anybody's
 * network map, gives way to a rule that drops the port, and waits until the device has said that the port is a decoy
 * and not a program.
 */
async function attemptsFor(policy, storedRules, organizationId) {
  if (!isPostgres()) return [];
  const { rows } = await getPgPool().query(
    `SELECT n.overlay_ipv4 AS address, d.port FROM decoys d JOIN nodes n ON n.id = d.node_id
      WHERE d.organization_id = $1 AND d.node_id <> $2 AND d.state = 'active' ORDER BY n.id, d.port`,
    [organizationId, policy.node_id]
  );
  if (rows.length === 0) return [];
  const reachable = require('./NetmapService').permittedPeerVIPs(policy);
  const { dropFor } = require('./ServiceAccess');
  return rows
    .filter(({ address, port }) => {
      if (!reachable.has(address)) return false;
      const door = { destination_cidr: `${address}/32`, protocol: 'TCP', port_start: port };
      return !dropFor(storedRules, door)(policy.overlay_ipv4);
    })
    .map(({ address, port }) => ({
      allowed_peer_vip: address,
      protocol: 'TCP',
      port_ranges: [{ start: port, end: port }],
      action: 'ACCEPT',
      is_directional: true
    }));
}

async function create(organizationId, { node_id: nodeId, kind, port }, { actorId, sight }) {
  return transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT n.id, n.name, n.node_capabilities FROM nodes n
        WHERE n.id = $1 AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2 AND ${visible('n', '$3')} FOR UPDATE`,
      [nodeId, organizationId, sight]
    );
    if (rows.length === 0) throw refuse(404, 'no_such_device', 'no such device');
    if (!(rows[0].node_capabilities || []).includes(CAPABILITY)) {
      throw refuse(
        409,
        'device_cannot',
        shown('this device cannot hold a decoy: it is a phone, or its NeroNet is too old')
      );
    }
    const service = await client.query("SELECT 1 FROM services WHERE node_id = $1 AND port = $2 AND protocol = 'TCP'", [
      nodeId,
      port
    ]);
    if (service.rows.length > 0) throw refuse(409, 'port_has_service', 'this port of the device has a service');
    const count = await client.query('SELECT COUNT(*)::int AS n FROM decoys WHERE node_id = $1', [nodeId]);
    if (count.rows[0].n >= MAX_PER_DEVICE) {
      throw refuse(409, 'too_many_decoys', `at most ${MAX_PER_DEVICE} decoys on one device`);
    }
    const made = await client.query(
      `INSERT INTO decoys (id, organization_id, node_id, kind, port, created_by) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (node_id, port) DO NOTHING RETURNING *`,
      [newId('dcy'), organizationId, nodeId, kind, port, actorId]
    );
    if (made.rows.length === 0) throw refuse(409, 'port_has_decoy', 'this port of the device already is a decoy');
    await moveVersion(client);
    return { ...made.rows[0], device_name: rows[0].name };
  });
}

async function remove(organizationId, decoyId, { sight }) {
  return transaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM decoys d USING nodes n WHERE d.id = $1 AND d.organization_id = $2 AND n.id = d.node_id
          AND ${visible('n', '$3')} RETURNING d.*, n.name AS device_name`,
      [decoyId, organizationId, sight]
    );
    if (rows.length === 0) throw refuse(404, 'no_such_decoy', 'no such decoy');
    await moveVersion(client);
    return rows[0];
  });
}

/**
 * The addresses of single devices that a node was given with its peers. WireGuard brings it packets from others only
 * through a peer that carries whole networks, and such an address says nothing about a device.
 */
async function addressesKnownTo(nodeId) {
  const netmap = await require('./NetmapService').buildNetmap(nodeId);
  const single = netmap.peers.flatMap((p) => p.allowed_ips).filter((ip) => /^[^:]*\/32$|:.*\/128$/.test(ip));
  return single.map((ip) => ip.slice(0, ip.indexOf('/')));
}

/** What a node says about its own decoys (POST /v4/control/decoys). The id is that of the credential it came with. */
async function report(nodeId, { active, in_use: inUse, touches }) {
  const known = await getPgPool().query(
    `SELECT id, name, COALESCE(organization_id, '${DEFAULT_ORG}') AS organization_id FROM nodes WHERE id = $1`,
    [nodeId]
  );
  const node = known.rows[0];
  if (!node) return;
  const organizationId = node.organization_id;
  const knownToIt = touches.length === 0 ? [] : await addressesKnownTo(node.id);
  const alarms = await transaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE decoys d SET state = said.state
         FROM (SELECT unnest($2::int[]) AS port, 'active' AS state
               UNION ALL SELECT unnest($3::int[]), 'in_use') said
        WHERE d.node_id = $1 AND d.port = said.port AND d.state <> said.state`,
      [node.id, active, inUse.filter((port) => !active.includes(port))]
    );
    // Who may try a decoy depends on its state (attemptsFor).
    if (rowCount > 0) await moveVersion(client);
    return touches.length === 0 ? [] : keep(client, node, organizationId, touches, knownToIt);
  });
  for (const alarm of alarms) {
    const who = alarm.source_name || 'An unknown address';
    await logAuditEvent({
      eventType: 'DECOY_TOUCHED',
      organizationId,
      severity: 'critical',
      targetId: alarm.source_node_id || node.id,
      targetType: 'node',
      message: `${who} tried to use a decoy on ${node.name || node.id}, port ${alarm.port}`,
      metadata: {
        decoy_id: alarm.decoy_id,
        decoy_node_id: node.id,
        port: alarm.port,
        source_node_id: alarm.source_node_id,
        source_address: alarm.source_address,
        person_user_id: alarm.person_user_id
      }
    });
  }
}

/**
 * Store the touches; answers with those that are an alarm now and were none before.
 *
 * A device can say what it likes about its own decoys, so the rows and the alarms it can cause are bounded: one row for
 * a device it really has to do with, one for all other addresses together, and MAX_ALARMS an hour for a decoy.
 */
async function keep(client, node, organizationId, touches, knownToIt) {
  const decoys = await client.query('SELECT id, port FROM decoys WHERE node_id = $1', [node.id]);
  const decoyOn = new Map(decoys.rows.map((d) => [d.port, d.id]));
  const sources = await client.query(
    `SELECT n.id, n.name, host(n.overlay_ipv4::inet) AS v4, host(NULLIF(n.overlay_ipv6, '')::inet) AS v6,
            EXISTS (SELECT 1 FROM decoy_expected e WHERE e.node_id = n.id) AS expected
       FROM nodes n
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1
        AND (n.overlay_ipv4::inet = ANY($2::inet[]) OR NULLIF(n.overlay_ipv6, '')::inet = ANY($2::inet[]))`,
    [organizationId, touches.map((t) => t.peer_address).filter((ip) => knownToIt.includes(ip))]
  );
  const deviceAt = new Map(
    sources.rows.flatMap((n) => [
      [n.v4, n],
      [n.v6, n]
    ])
  );
  const people = await require('./DevicePersonService').peopleOf(organizationId, client);
  const merged = new Map();
  for (const t of touches) {
    const device = deviceAt.get(t.peer_address);
    if (!decoyOn.has(t.port) || device?.expected) continue;
    const key = `${t.port} ${device?.id || ''}`;
    const sum = merged.get(key);
    if (!sum) {
      merged.set(key, { ...t, device });
      continue;
    }
    sum.opened += t.opened;
    sum.spoke += t.spoke;
    sum.first_seconds_ago = Math.max(sum.first_seconds_ago, t.first_seconds_ago);
    if (t.last_seconds_ago < sum.last_seconds_ago) sum.peer_address = t.peer_address;
    sum.last_seconds_ago = Math.min(sum.last_seconds_ago, t.last_seconds_ago);
  }
  const alarms = [];
  for (const { device, ...t } of merged.values()) {
    const { rows } = await client.query(
      `INSERT INTO decoy_touches AS kept (id, decoy_id, source_node_id, source_name, source_address, person_user_id,
                                          opened, spoke, first_at, last_at, last_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW() - $9::bigint * INTERVAL '1 second', NOW() - $10::bigint * INTERVAL '1 second', $11)
       ON CONFLICT (decoy_id, source_address) WHERE reviewed_at IS NULL
       DO UPDATE SET opened = kept.opened + EXCLUDED.opened, spoke = kept.spoke + EXCLUDED.spoke,
                     first_at = LEAST(kept.first_at, EXCLUDED.first_at), last_at = GREATEST(kept.last_at, EXCLUDED.last_at),
                     last_address = EXCLUDED.last_address
       RETURNING *`,
      [
        newId('dct'),
        decoyOn.get(t.port),
        device?.id || null,
        device?.name || null,
        // One row for a device, whichever of its addresses it used.
        device?.v4 || '',
        people.get(device?.id)?.person_id || null,
        t.opened,
        t.spoke,
        t.first_seconds_ago,
        t.last_seconds_ago,
        t.peer_address
      ]
    );
    // One that came when the hour had no alarm left has it with a later attempt.
    if (Number(rows[0].spoke) === 0 || rows[0].alarmed_at !== null) continue;
    const alarm = await client.query(
      `UPDATE decoy_touches SET alarmed_at = NOW()
        WHERE id = $1 AND (SELECT COUNT(*) FROM decoy_touches
                            WHERE decoy_id = $2 AND alarmed_at > NOW() - INTERVAL '1 hour') < $3`,
      [rows[0].id, rows[0].decoy_id, MAX_ALARMS]
    );
    if (alarm.rowCount > 0) alarms.push({ ...rows[0], port: t.port });
  }
  return alarms;
}

/** The decoys, who tried them, and the devices that may, for the people who run the network. */
async function list(organizationId, { sight }) {
  const pool = getPgPool();
  const [decoys, touches, devices] = await Promise.all([
    pool.query(
      `SELECT d.id, d.node_id, d.kind, d.port, d.state, d.created_at, n.name AS device_name, n.overlay_ipv4 AS address
         FROM decoys d JOIN nodes n ON n.id = d.node_id
        WHERE d.organization_id = $1 AND ${visible('n', '$2')} ORDER BY LOWER(n.name), n.id, d.port`,
      [organizationId, sight]
    ),
    pool.query(
      `SELECT t.id, t.decoy_id, d.kind, d.port, d.node_id, n.name AS device_name,
              t.source_node_id, COALESCE(s.name, t.source_name) AS source_name, t.source_address,
              -- An address alone says nothing about who had it. That of a hidden device is not shown either.
              CASE WHEN t.source_address = '' AND NOT EXISTS (
                SELECT 1 FROM nodes a WHERE ${hiddenNode('a', '$2')}
                   AND (a.overlay_ipv4::inet = t.last_address::inet OR NULLIF(a.overlay_ipv6, '')::inet = t.last_address::inet)
              ) THEN t.last_address END AS last_address,
              COALESCE(s.is_quarantined, FALSE) AS source_blocked, u.username AS person,
              LEAST(t.opened, 2147483647)::int AS opened, LEAST(t.spoke, 2147483647)::int AS spoke, t.first_at, t.last_at, t.reviewed_at
         FROM decoy_touches t JOIN decoys d ON d.id = t.decoy_id JOIN nodes n ON n.id = d.node_id
         LEFT JOIN nodes s ON s.id = t.source_node_id LEFT JOIN users u ON u.id = t.person_user_id
        WHERE d.organization_id = $1 AND ${visible('n', '$2')} AND (s.id IS NULL OR ${visible('s', '$2')})
        ORDER BY t.reviewed_at IS NOT NULL, t.spoke = 0, t.last_at DESC, t.id LIMIT ${MAX_LISTED}`,
      [organizationId, sight]
    ),
    pool.query(
      `SELECT n.id, n.name, '${CAPABILITY}' = ANY(n.node_capabilities) AS can_hold,
              EXISTS (SELECT 1 FROM decoy_expected e WHERE e.node_id = n.id) AS expected
         FROM nodes n WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${visible('n', '$2')}
        ORDER BY LOWER(n.name), n.id`,
      [organizationId, sight]
    )
  ]);
  return {
    decoys: decoys.rows,
    touches: touches.rows,
    devices: devices.rows.map(({ id, name, can_hold }) => ({ id, name, can_hold })),
    expected: devices.rows.filter((d) => d.expected).map(({ id, name }) => ({ id, name }))
  };
}

/** Somebody has looked at a touch. With `expected`, the device does this on purpose: nothing more is kept about it. */
async function review(organizationId, touchId, { expected }, { actorId, sight }) {
  return transaction(async (client) => {
    const { rows } = await client.query(
      `SELECT t.*, d.port, n.id AS device_id, n.name AS device_name FROM decoy_touches t JOIN decoys d ON d.id = t.decoy_id JOIN nodes n ON n.id = d.node_id
         LEFT JOIN nodes s ON s.id = t.source_node_id
        WHERE t.id = $1 AND d.organization_id = $2 AND t.reviewed_at IS NULL
          AND ${visible('n', '$3')} AND (s.id IS NULL OR ${visible('s', '$3')}) FOR UPDATE OF t`,
      [touchId, organizationId, sight]
    );
    const touch = rows[0];
    if (!touch) throw refuse(404, 'no_such_touch', 'nothing like this is waiting');
    if (expected && !touch.source_node_id) {
      throw refuse(409, 'unknown_device', 'only a device of the network can be expected');
    }
    if (expected) {
      await client.query('INSERT INTO decoy_expected (node_id, created_by) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
        touch.source_node_id,
        actorId
      ]);
    }
    // The other attempts of the device go along, but not those the reader does not see.
    await client.query(
      `UPDATE decoy_touches t SET reviewed_at = NOW(), reviewed_by = $2
        WHERE t.reviewed_at IS NULL AND (t.id = $1 OR ($3::text IS NOT NULL AND t.source_node_id = $3
          AND EXISTS (SELECT 1 FROM decoys d JOIN nodes n ON n.id = d.node_id
                       WHERE d.id = t.decoy_id AND ${visible('n', '$4')})))`,
      [touchId, actorId, expected ? touch.source_node_id : null, sight]
    );
    return touch;
  });
}

/** Keep what a device does to decoys again. */
async function watchAgain(organizationId, nodeId, { sight }) {
  const { rows } = await getPgPool().query(
    `DELETE FROM decoy_expected e USING nodes n WHERE e.node_id = $1 AND n.id = e.node_id
        AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2 AND ${visible('n', '$3')} RETURNING n.id, n.name`,
    [nodeId, organizationId, sight]
  );
  if (rows.length === 0) throw refuse(404, 'no_such_device', 'no such device');
  return rows[0];
}

/** Forget what is old. Removing rows is safe to do from every instance. */
const forget = () =>
  getPgPool().query("DELETE FROM decoy_touches WHERE last_at < NOW() - $1::int * INTERVAL '1 day'", [KEEP_DAYS]);

let timer = null;

function startSweeper(intervalMs = 3_600_000) {
  if (timer) return;
  timer = setInterval(() => {
    forget().catch((err) => logger.warn(`[DECOYS] forgetting old attempts failed: ${err.message}`));
  }, intervalMs);
  timer.unref();
}

module.exports = {
  CAPABILITY,
  PORT_OF,
  KEEP_DAYS,
  FIRST_PASSING_PORT,
  portsOf,
  attemptsFor,
  create,
  remove,
  report,
  list,
  review,
  watchAgain,
  forget,
  startSweeper
};
