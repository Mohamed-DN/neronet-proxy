/**
 * The port that a device's home router opens for it (ADR 0083). An administrator switches it on for one device; the device
 * asks the router (NAT-PMP or UPnP) for its WireGuard port and for nothing else, and says what the router answered.
 */
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { shown } = require('../utils/products');

/** What a device that can ask its router reports at registration. */
const CAPABILITY = 'router-port-v1';

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

const canAsk = (row) => (row.node_capabilities || []).includes(CAPABILITY);

/** What the page shows, null for a device that cannot ask. The answer of a device that is silent is not today's. */
function view(row) {
  if (!canAsk(row)) return null;
  const on = Boolean(row.router_port);
  return { on, ...(on && row.is_healthy && row.router_port_state ? row.router_port_state : { state: null }) };
}

async function choose(node, on, actor, ip) {
  if (typeof on !== 'boolean') throw refuse(400, 'invalid_request', 'on must be true or false');
  if (on && !canAsk(node)) {
    throw refuse(
      409,
      'device_cannot_ask',
      shown('this device does not ask its router: update its NeroNet, or it was told not to')
    );
  }
  const { rows } = await getPgPool().query(
    `UPDATE nodes SET router_port = $2, router_port_state = NULL, updated_at = NOW()
      WHERE id = $1 AND router_port <> $2 RETURNING *`,
    [node.id, on]
  );
  if (!rows[0]) return node;
  await require('./AclEngine').bumpNetmap();
  logAuditEvent({
    eventType: on ? 'NODE_ROUTER_PORT_ON' : 'NODE_ROUTER_PORT_OFF',
    organizationId: node.organization_id || 'org-default',
    severity: on ? 'warning' : 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: node.id,
    targetType: 'node',
    message: on
      ? `${node.id} may ask its home router to open its WireGuard port`
      : `${node.id} closes the port at its home router`,
    ipAddress: ip
  });
  return rows[0];
}

/** Keeps what the device says its router answered. True when that is news. */
async function record(nodeId, { state, port, with: by, code }) {
  const said = { state, ...(port && { port }), ...(by && { with: by }), ...(code && { code }) };
  const { rowCount } = await getPgPool().query(
    `UPDATE nodes SET router_port_state = $2 WHERE id = $1 AND router_port AND router_port_state IS DISTINCT FROM $2::jsonb`,
    [nodeId, JSON.stringify(said)]
  );
  return rowCount > 0;
}

module.exports = { CAPABILITY, canAsk, view, choose, record };
