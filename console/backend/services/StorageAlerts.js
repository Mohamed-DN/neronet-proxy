/**
 * What is wrong with the storage servers of the network (ADR 0059). A NeroFS server tells the NeroNet node of its
 * computer (pkg/meshnode/storagealerts.go), and the node tells it here with its heartbeat. The administrators read it in
 * the console, and AlertService tells their browsers.
 *
 * Where no node runs beside the file server, the program that fetches the orders for file spaces brings the same lists
 * with its token (ADR 0080).
 */
const { getPgPool, isPostgres } = require('../db/index');

/** What a node that listens for a storage server reports at registration. */
const CAPABILITY = 'storage-alerts-v1';
const DEFAULT_ORG = 'org-default';
/** One computer has no more; the rest are leftovers of servers set up anew. */
const MAX_PER_NODE = 4;
/** A server repeats its list every minute. After this long without one it does not answer. */
const SILENT_MINUTES = 5;
/** One that said it stops, such as for its backup at night, has this long to come back. */
const STOPPED_MINUTES = 120;
/** After this long it was put away. */
const FORGOTTEN_DAYS = 7;
/** A list that says the same is written again only to keep its time fresh, not at every heartbeat. */
const REFRESH_SECONDS = 30;

/**
 * The server is silent, not the device: the device was heard in the last two minutes. The time of a list can be one and
 * a half minutes behind that of its device, so a device that goes away takes its servers with it without a word. When it
 * comes back, the time of its servers starts anew.
 */
const SILENT = `(GREATEST(s.heard_at, CASE WHEN s.resumed_at <= NOW() THEN s.resumed_at END) < NOW() - make_interval(mins => CASE WHEN s.stopped THEN ${STOPPED_MINUTES} ELSE ${SILENT_MINUTES} END)
  AND n.last_heartbeat > NOW() - INTERVAL '2 minutes' AND '${CAPABILITY}' = ANY(n.node_capabilities))`;
/** What the console shows. `unheard`: nothing is known now, because the device is away or no longer listens. */
const STATE = `CASE WHEN ${SILENT} THEN 'silent' WHEN s.stopped THEN 'stopped'
  WHEN s.heard_at < NOW() - INTERVAL '${SILENT_MINUTES} minutes' THEN 'unheard' ELSE 'heard' END`;
const REMEMBERED = `s.heard_at > NOW() - INTERVAL '${FORGOTTEN_DAYS} days'`;

/** The program beside a file server brings its lists every minute. After this long without them nobody knows how it is. */
const PROGRAM_SILENT_MINUTES = 15;
/** SILENT and STATE for the lists that a program brings: `s` is provider_storage, `p` space_providers. */
const LINK_SILENT = `(GREATEST(s.heard_at, CASE WHEN p.storage_resumed_at <= NOW() THEN p.storage_resumed_at END) < NOW() - make_interval(mins => CASE WHEN s.stopped THEN ${STOPPED_MINUTES} ELSE ${SILENT_MINUTES} END)
  AND p.storage_said_at > NOW() - INTERVAL '2 minutes')`;
const LINK_STATE = `CASE WHEN ${LINK_SILENT} THEN 'silent' WHEN s.stopped THEN 'stopped'
  WHEN s.heard_at < NOW() - INTERVAL '${SILENT_MINUTES} minutes' THEN 'unheard' ELSE 'heard' END`;
/** The program is not heard, with a server beside it that did not say it stops for so long. */
const PROGRAM_SILENT = `(p.storage_said_at < NOW() - INTERVAL '${PROGRAM_SILENT_MINUTES} minutes' AND EXISTS (
  SELECT 1 FROM provider_storage s WHERE s.provider_id = p.id AND ${REMEMBERED}
     AND (NOT s.stopped OR s.heard_at < NOW() - INTERVAL '${STOPPED_MINUTES} minutes')))`;

/**
 * Puts `reports` in place of what `owner` said before. `table` and `column` say whose lists they are: a device's or those
 * of the program beside a file server.
 */
async function keep(client, { table, column, owner }, reports) {
  // The owner turned it off: nothing it said before counts any more, and its silence means nothing.
  const off = reports.filter((r) => r.ends === 'off').map((r) => r.server);
  if (off.length > 0) {
    await client.query(`DELETE FROM ${table} WHERE ${column} = $1 AND server = ANY($2)`, [owner, off]);
  }
  const { rowCount } = await client.query(
    `INSERT INTO ${table} AS s (${column}, server, heard_at, open, stopped)
     SELECT DISTINCT ON (r.server) $1, r.server, NOW() - make_interval(secs => r.age_seconds), r.open, r.ends IS NOT NULL
       FROM jsonb_to_recordset($2::jsonb) AS r(server text, age_seconds int, open jsonb, ends text)
     ON CONFLICT (${column}, server) DO UPDATE SET heard_at = EXCLUDED.heard_at, open = EXCLUDED.open, stopped = EXCLUDED.stopped
       WHERE s.heard_at > NOW() -- the clock of this server was set back
          OR s.open <> EXCLUDED.open OR s.stopped <> EXCLUDED.stopped OR s.heard_at < EXCLUDED.heard_at - INTERVAL '${REFRESH_SECONDS} seconds'`,
    [owner, JSON.stringify(reports.filter((r) => r.ends !== 'off'))]
  );
  if (rowCount === 0) return;
  await client.query(
    `DELETE FROM ${table} s WHERE ${column} = $1 AND (NOT ${REMEMBERED} OR server NOT IN (
       SELECT server FROM ${table} WHERE ${column} = $1 ORDER BY heard_at DESC, server LIMIT ${MAX_PER_NODE}))`,
    [owner]
  );
}

/** Keeps what a device says of the storage servers on it. The caller has checked that it is the device itself. */
async function record(nodeId, reports) {
  if (!isPostgres() || reports.length === 0) return;
  await keep(getPgPool(), { table: 'storage_servers', column: 'node_id', owner: nodeId }, reports);
}

/**
 * The same from the program beside a file server, which may only bring those. `client` holds the row of the provider, so
 * that nothing is written for a token that has just ended.
 */
async function recordLink(client, providerId, reports) {
  await client.query(
    `UPDATE space_providers SET storage_said_at = NOW(),
            storage_resumed_at = CASE WHEN storage_said_at BETWEEN NOW() - INTERVAL '2 minutes' AND NOW()
              THEN storage_resumed_at ELSE NOW() END
      WHERE id = $1`,
    [providerId]
  );
  if (reports.length > 0)
    await keep(client, { table: 'provider_storage', column: 'provider_id', owner: providerId }, reports);
}

/** The token ended: what came with it counts no more. */
async function forgetLink(client, providerId) {
  await client.query('DELETE FROM provider_storage WHERE provider_id = $1', [providerId]);
  await client.query('UPDATE space_providers SET storage_said_at = NULL, storage_resumed_at = NULL WHERE id = $1', [
    providerId
  ]);
}

/** A device is heard again after an absence. To be called before its heartbeat counts. */
async function resume(nodeId) {
  if (!isPostgres()) return;
  await getPgPool().query('UPDATE storage_servers SET resumed_at = NOW() WHERE node_id = $1', [nodeId]);
}

/**
 * The storage servers and what is wrong with each, for the people who run the network. `forProgram`: only what an alert
 * would tell of (ADR 0084), so nothing of a device that is kept out, or beside a service on a hidden one.
 */
async function list(organizationId, { seesHidden, forProgram = false }) {
  const { rows } = await getPgPool().query(
    `SELECT s.node_id, n.name AS device_name, s.server, s.heard_at, ${STATE} AS state, s.open
       FROM storage_servers s JOIN nodes n ON n.id = s.node_id
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${REMEMBERED}
        AND ($2 OR NOT EXISTS (SELECT 1 FROM compartments c WHERE c.is_hidden
              AND c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))
        AND NOT ($3 AND (n.is_quarantined OR n.admission_hold IS NOT NULL))
      ORDER BY LOWER(n.name), n.id, s.server`,
    [organizationId, seesHidden, forProgram]
  );
  const { rows: linked } = await getPgPool().query(
    `SELECT p.id AS provider_id, p.name AS device_name, s.server, s.heard_at, ${LINK_STATE} AS state, s.open
       FROM provider_storage s JOIN space_providers p ON p.id = s.provider_id
      WHERE p.organization_id = $1 AND ${REMEMBERED}
        AND NOT ($2 AND EXISTS (SELECT 1 FROM services v JOIN nodes n ON n.id = v.node_id JOIN compartments c
              ON c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))
              WHERE v.id = p.service_id AND c.is_hidden))
      ORDER BY LOWER(p.name), p.id, s.server`,
    [organizationId, forProgram]
  );
  return { servers: [...rows, ...linked] };
}

module.exports = {
  CAPABILITY,
  SILENT,
  LINK_SILENT,
  PROGRAM_SILENT,
  REMEMBERED,
  STOPPED_MINUTES,
  record,
  recordLink,
  forgetLink,
  resume,
  list
};
