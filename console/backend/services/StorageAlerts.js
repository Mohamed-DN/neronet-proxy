/**
 * What is wrong with the storage servers of the network (ADR 0059). A NeroFS server tells the NeroNet node of its
 * computer (pkg/meshnode/storagealerts.go), and the node tells it here with its heartbeat. The administrators read it in
 * the console, and AlertService tells their browsers.
 */
const { getPgPool, isPostgres } = require('../db/index');

/** What a node that listens for a storage server reports at registration. */
const CAPABILITY = 'storage-alerts-v1';
const DEFAULT_ORG = 'org-default';
/** One computer has no more; the rest are leftovers of servers set up anew. */
const MAX_PER_NODE = 4;
/** A server repeats its list every minute. After this long without one it does not answer. */
const SILENT_MINUTES = 5;
/** After this long it was put away. */
const FORGOTTEN_DAYS = 7;
/** A list that says the same is written again only to keep its time fresh, not at every heartbeat. */
const REFRESH_SECONDS = 30;

/**
 * The server is silent, not the device: the device was heard in the last two minutes. The time of a list can be one and
 * a half minutes behind that of its device, so a device that goes away takes its servers with it without a word.
 */
const SILENT = `(s.heard_at < NOW() - INTERVAL '${SILENT_MINUTES} minutes'
  AND n.last_heartbeat > NOW() - INTERVAL '2 minutes' AND '${CAPABILITY}' = ANY(n.node_capabilities))`;
const REMEMBERED = `s.heard_at > NOW() - INTERVAL '${FORGOTTEN_DAYS} days'`;

/** Keeps what a device says of the storage servers on it. The caller has checked that it is the device itself. */
async function record(nodeId, reports) {
  if (!isPostgres() || reports.length === 0) return;
  const pool = getPgPool();
  const { rowCount } = await pool.query(
    `INSERT INTO storage_servers AS s (node_id, server, heard_at, open)
     SELECT DISTINCT ON (r.server) $1, r.server, NOW() - make_interval(secs => r.age_seconds), r.open
       FROM jsonb_to_recordset($2::jsonb) AS r(server text, age_seconds int, open jsonb)
     ON CONFLICT (node_id, server) DO UPDATE SET heard_at = EXCLUDED.heard_at, open = EXCLUDED.open
       WHERE s.open <> EXCLUDED.open OR s.heard_at < EXCLUDED.heard_at - INTERVAL '${REFRESH_SECONDS} seconds'`,
    [nodeId, JSON.stringify(reports)]
  );
  if (rowCount === 0) return;
  await pool.query(
    `DELETE FROM storage_servers s WHERE node_id = $1 AND (NOT ${REMEMBERED} OR server NOT IN (
       SELECT server FROM storage_servers WHERE node_id = $1 ORDER BY heard_at DESC, server LIMIT ${MAX_PER_NODE}))`,
    [nodeId]
  );
}

/** The storage servers and what is wrong with each, for the people who run the network. */
async function list(organizationId, { seesHidden }) {
  const { rows } = await getPgPool().query(
    `SELECT s.node_id, n.name AS device_name, s.server, s.heard_at, ${SILENT} AS silent, s.open
       FROM storage_servers s JOIN nodes n ON n.id = s.node_id
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${REMEMBERED}
        AND ($2 OR NOT EXISTS (SELECT 1 FROM compartments c WHERE c.is_hidden
              AND c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))
      ORDER BY LOWER(n.name), n.id, s.server`,
    [organizationId, seesHidden]
  );
  return { servers: rows };
}

module.exports = { CAPABILITY, SILENT, REMEMBERED, record, list };
