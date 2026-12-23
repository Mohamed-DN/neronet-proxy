'use strict';

/**
 * How two devices reach each other now: directly, or through a relay and which one.
 *
 * Each node says so in peer_paths on its own heartbeat. It is kept for people who look at the
 * network map and nothing else reads it: only the latest report of each node, in Valkey, for
 * three minutes. There is no history and no address in it, and the report's traffic counters
 * and times are not kept, because who talks to whom and when is nobody's business here.
 */

const { getValkeyClient, NAMESPACE } = require('../db/valkey');
const logger = require('../utils/logger');

const TTL_SECONDS = 180;
const MAX_REPORTED = 4096;
const RELAY_ID = /^[A-Za-z0-9._-]{1,64}$/;

const key = (nodeId) => `${NAMESPACE ? `${NAMESPACE}:` : ''}paths:node:${nodeId}`;

// Without Valkey the console is one process, and this is where the reports stay.
const local = new Map();

/** peer id -> '' for a direct path, or the relay's id. A path the node has not just used is left out. */
function current(peerPaths) {
  const paths = Object.create(null);
  if (!Array.isArray(peerPaths) || peerPaths.length > MAX_REPORTED) return paths;
  for (const p of peerPaths) {
    if (!p || typeof p.peer_id !== 'string' || p.state !== 'observed') continue;
    if (p.transport === 'udp') paths[p.peer_id] = '';
    else if (p.transport === 'derp' && RELAY_ID.test(p.relay_id || '')) paths[p.peer_id] = p.relay_id;
  }
  return paths;
}

/** Replace what a node last said. The caller has checked that the heartbeat is the node's own. */
async function record(nodeId, peerPaths) {
  const value = JSON.stringify(current(peerPaths));
  const client = getValkeyClient();
  if (client) {
    try {
      await client.set(key(nodeId), value, 'EX', TTL_SECONDS);
      return;
    } catch (err) {
      logger.warn(`Paths of ${nodeId} not stored: ${err.message}`);
      return;
    }
  }
  const now = Date.now();
  for (const [id, entry] of local) if (entry.until <= now) local.delete(id);
  local.set(nodeId, { value, until: now + TTL_SECONDS * 1000 });
}

async function read(nodeIds) {
  const client = getValkeyClient();
  let values;
  if (client && nodeIds.length > 0) {
    try {
      values = await client.mget(nodeIds.map(key));
    } catch (err) {
      logger.warn(`Paths not read: ${err.message}`);
      return new Map();
    }
  } else {
    const now = Date.now();
    values = nodeIds.map((id) => (local.get(id)?.until > now ? local.get(id).value : null));
  }
  return new Map(nodeIds.map((id, i) => [id, values[i] ? JSON.parse(values[i]) : {}]));
}

/**
 * The function that says how a pair is connected, from what both ends last reported:
 * { transport: 'direct' | 'relayed' | null, transport_relay_id }. Null is "not known". The two
 * directions may differ for a while; a pair is direct only when no end uses a relay.
 */
async function between(nodeIds) {
  const paths = await read(nodeIds);
  return (a, b) => {
    const said = [paths.get(a)?.[b], paths.get(b)?.[a]].filter((v) => v !== undefined);
    const relay = said.find((v) => v !== '');
    if (relay) return { transport: 'relayed', transport_relay_id: relay };
    return { transport: said.length > 0 ? 'direct' : null, transport_relay_id: null };
  };
}

module.exports = { record, between, current };
