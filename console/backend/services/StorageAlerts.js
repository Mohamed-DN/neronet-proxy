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

/** Keeps what a device says of the storage servers on it. The caller has checked that it is the device itself. */
async function record(nodeId, reports) {
  if (!isPostgres() || reports.length === 0) return;
  const pool = getPgPool();
  // The owner turned it off: nothing it said before counts any more, and its silence means nothing.
  const off = reports.filter((r) => r.ends === 'off').map((r) => r.server);
  if (off.length > 0) {
    await pool.query('DELETE FROM storage_servers WHERE node_id = $1 AND server = ANY($2)', [nodeId, off]);
  }
  const { rowCount } = await pool.query(
    `INSERT INTO storage_servers AS s (node_id, server, heard_at, open, stopped)
     SELECT DISTINCT ON (r.server) $1, r.server, NOW() - make_interval(secs => r.age_seconds), r.open, r.ends IS NOT NULL
       FROM jsonb_to_recordset($2::jsonb) AS r(server text, age_seconds int, open jsonb, ends text)
     ON CONFLICT (node_id, server) DO UPDATE SET heard_at = EXCLUDED.heard_at, open = EXCLUDED.open, stopped = EXCLUDED.stopped
       WHERE s.heard_at > NOW() -- the clock of this server was set back
          OR s.open <> EXCLUDED.open OR s.stopped <> EXCLUDED.stopped OR s.heard_at < EXCLUDED.heard_at - INTERVAL '${REFRESH_SECONDS} seconds'`,
    [nodeId, JSON.stringify(reports.filter((r) => r.ends !== 'off'))]
  );
  if (rowCount === 0) return;
  await pool.query(
    `DELETE FROM storage_servers s WHERE node_id = $1 AND (NOT ${REMEMBERED} OR server NOT IN (
       SELECT server FROM storage_servers WHERE node_id = $1 ORDER BY heard_at DESC, server LIMIT ${MAX_PER_NODE}))`,
    [nodeId]
  );
}

/** A device is heard again after an absence. To be called before its heartbeat counts. */
async function resume(nodeId) {
  if (!isPostgres()) return;
  await getPgPool().query('UPDATE storage_servers SET resumed_at = NOW() WHERE node_id = $1', [nodeId]);
}

/** The storage servers and what is wrong with each, for the people who run the network. */
async function list(organizationId, { seesHidden }) {
  const { rows } = await getPgPool().query(
    `SELECT s.node_id, n.name AS device_name, s.server, s.heard_at, ${STATE} AS state, s.open
       FROM storage_servers s JOIN nodes n ON n.id = s.node_id
      WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${REMEMBERED}
        AND ($2 OR NOT EXISTS (SELECT 1 FROM compartments c WHERE c.is_hidden
              AND c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, '${DEFAULT_ORG}'))))
      ORDER BY LOWER(n.name), n.id, s.server`,
    [organizationId, seesHidden]
  );
  return { servers: rows };
}

module.exports = { CAPABILITY, SILENT, REMEMBERED, record, resume, list };
