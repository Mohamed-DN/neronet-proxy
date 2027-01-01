const { publishTopologyEvent: publish, subscribeTopologyEvents, TOPOLOGY_CHANNEL } = require('../db/valkey');
const logger = require('../utils/logger');

let wsBroadcastHandler = null;

function registerWsBroadcaster(broadcaster) {
  wsBroadcastHandler = broadcaster;
}

function initTopologySync() {
  subscribeTopologyEvents((eventData) => {
    if (wsBroadcastHandler && typeof wsBroadcastHandler === 'function') {
      try {
        Promise.resolve(wsBroadcastHandler(eventData)).catch((err) => {
          logger.error(`Error in WebSocket broadcast distributor: ${err.message}`);
        });
      } catch (err) {
        logger.error(`Error in WebSocket broadcast distributor: ${err.message}`);
      }
    }
  });
  logger.info(`TopologySync service active on channel '${TOPOLOGY_CHANNEL}'`);
}

/**
 * Publish an event. One that names a device of a hidden group is marked and carries the places that open every such
 * group at this moment (ADR 0098): the stream gives it to those sights alone (ws/topologyServer.js).
 */
async function publishTopologyEvent(event) {
  const places = await placesFor(event);
  await publish(places ? { ...event, hidden: true, places } : event);
}

/** The places that may hear of it, or null when it names nothing hidden. */
async function placesFor({ node, node_id, payload, source_node_id, target_node_id }) {
  const ids = [node?.id, node?.node_id, node_id, payload?.node_id, source_node_id, target_node_id]
    .filter(Boolean)
    .map(String);
  if (ids.length === 0) return null;
  // A deleted device has no row left: what the caller read before it went says where it was.
  const wasIn = node?.compartment_id || (node?.organization_id ? `cmp-${node.organization_id}` : null);
  try {
    const { getPgPool } = require('../db/index');
    // The group the event itself states counts too: the device may have left it since the event was made up.
    const res = await getPgPool().query(
      `WITH found AS (SELECT compartment_id, organization_id FROM nodes WHERE id = ANY($1::text[])),
            named AS (
              SELECT id FROM compartments WHERE is_hidden AND id IN (
                SELECT COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) FROM found
                UNION ALL SELECT $2::text
                UNION ALL SELECT $3::text WHERE NOT EXISTS (SELECT 1 FROM found)))
       SELECT (SELECT COUNT(*) FROM named)::int AS hidden,
              ARRAY(SELECT o.place::text FROM hidden_openings o JOIN named ON named.id = o.compartment_id
                     GROUP BY o.place HAVING COUNT(*) = (SELECT COUNT(*) FROM named)) AS places`,
      [ids, node?.compartment_id || null, wasIn]
    );
    const [{ hidden, places }] = res.rows;
    return hidden > 0 ? places : null;
  } catch (err) {
    // Not known: said to nobody rather than to somebody who may not know.
    logger.warn(`Topology event kept from every session: ${err.message}`);
    return [];
  }
}

async function broadcastNodeEvent(eventType, nodeData, actorUser = null) {
  const payload = {
    event: eventType,
    node: nodeData,
    node_id: nodeData?.id,
    user_id: nodeData?.user_id,
    // The WebSocket fan-out delivers an event only within its organisation.
    organization_id: await organizationOf(nodeData),
    action: eventType,
    actor: actorUser ? { id: actorUser.id, username: actorUser.username } : null,
    timestamp: new Date().toISOString()
  };

  await publishTopologyEvent(payload);
}

/**
 * The organisation a node event belongs to: the node's, else its owner's. Callers pass
 * whatever they have, sometimes only id, name and owner (a deleted node).
 */
async function organizationOf(nodeData) {
  if (!nodeData) return null;
  if (nodeData.organization_id) return nodeData.organization_id;
  try {
    const { getPgPool } = require('../db/index');
    const pool = getPgPool();
    if (nodeData.id) {
      const res = await pool.query('SELECT organization_id FROM nodes WHERE id = $1', [nodeData.id]);
      if (res.rows[0]) return res.rows[0].organization_id || 'org-default';
    }
    if (nodeData.user_id) {
      const res = await pool.query('SELECT organization_id FROM users WHERE id = $1', [nodeData.user_id]);
      if (res.rows[0]) return res.rows[0].organization_id || 'org-default';
    }
  } catch (err) {
    // Unknown organisation: the event then reaches the super-admin and the owner only.
  }
  return null;
}

module.exports = {
  initTopologySync,
  registerWsBroadcaster,
  broadcastNodeEvent,
  publishTopologyEvent,
  TOPOLOGY_CHANNEL
};
