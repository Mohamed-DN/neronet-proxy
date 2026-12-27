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

/** Publish an event, marked when it names a device of a hidden compartment (ADR 0082). */
async function publishTopologyEvent(event) {
  await publish((await namesHidden(event)) ? { ...event, hidden: true } : event);
}

async function namesHidden({ node, node_id, payload, source_node_id, target_node_id }) {
  const ids = [node?.id, node?.node_id, node_id, payload?.node_id, source_node_id, target_node_id]
    .filter(Boolean)
    .map(String);
  if (ids.length === 0) return false;
  // A deleted device has no row left: what the caller read before it went says where it was.
  const wasIn = node?.compartment_id || (node?.organization_id ? `cmp-${node.organization_id}` : null);
  try {
    const { getPgPool } = require('../db/index');
    const res = await getPgPool().query(
      `WITH found AS (SELECT compartment_id, organization_id FROM nodes WHERE id = ANY($1::text[]))
       SELECT 1 FROM compartments WHERE is_hidden AND id IN (
         SELECT COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) FROM found
         UNION ALL SELECT $2::text WHERE NOT EXISTS (SELECT 1 FROM found))`,
      [ids, wasIn]
    );
    return res.rows.length > 0;
  } catch (err) {
    // Not known: said to fewer people rather than to more.
    logger.warn(`Topology event kept to the root tier: ${err.message}`);
    return true;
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
