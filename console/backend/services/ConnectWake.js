/**
 * A program wakes the one computer its key names (ADR 0084). The device beside that computer hears of it with its next
 * heartbeat and sends the packet (pkg/meshnode/lanwake.go).
 */
const { getPgPool, isPostgres } = require('../db/index');
const HomeNetwork = require('./HomeNetwork');
const WholeNetwork = require('./WholeNetwork');
const { nodeVisibility } = require('./FleetVisibility');
const { logAuditEvent } = require('../utils/audit');

/** A device beats every 15 seconds. One that hears of it later wakes nothing: nobody waits for that any more. */
const WAIT_SECONDS = 45;
/** As many as a node takes from one answer. */
const AT_ONCE = 8;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

const FROM = `
  FROM services s JOIN nodes n ON n.id = s.node_id`;

/** What can be woken in an organisation, by name. */
async function computers(organizationId) {
  const seen = nodeVisibility('standard', {}, 1);
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.name ${FROM} ${seen.join}
      WHERE s.organization_id = $1 AND s.lan_host IS NOT NULL AND s.wake AND ${seen.where} ORDER BY LOWER(s.name), s.id`,
    [organizationId]
  );
  return rows;
}

/** The computer, if it can be woken now. One that is gone, or hidden now, answers like one that never was. */
async function able(serviceId, organizationId) {
  const seen = nodeVisibility('standard', {}, 2);
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.name, s.lan_wakes, n.id AS node_id, n.last_heartbeat, n.node_capabilities,
            n.is_quarantined OR n.admission_hold IS NOT NULL AS held
       ${FROM} ${seen.join}
      WHERE s.id = $1 AND s.organization_id = $2 AND s.lan_host IS NOT NULL AND s.wake AND ${seen.where}`,
    [serviceId, organizationId]
  );
  const thing = rows[0];
  if (!thing) throw refuse(404, 'no_such_computer', 'no such computer');
  const heard = (await WholeNetwork.lastHeard([{ id: thing.node_id, last_heartbeat: thing.last_heartbeat }])).get(
    thing.node_id
  );
  const can =
    !thing.held &&
    thing.lan_wakes &&
    Date.now() - heard < WholeNetwork.GONE_AFTER_MS &&
    (thing.node_capabilities || []).includes(HomeNetwork.WAKE_NOW_CAPABILITY);
  if (!can) {
    throw Object.assign(refuse(409, 'cannot_wake_now', 'the device beside this computer cannot wake it now'), {
      name_of: thing.name
    });
  }
  return thing;
}

/** Asks for it with a key. */
async function ask(key, { ipAddress } = {}) {
  const thing = await able(key.wake_service_id, key.organization_id);
  await getPgPool().query('UPDATE connect_keys SET wake_asked_at = NOW() WHERE id = $1 AND ended_at IS NULL', [key.id]);
  await logAuditEvent({
    eventType: 'CONNECT_KEY_WAKE',
    organizationId: key.organization_id,
    severity: 'info',
    targetId: key.id,
    targetType: 'connect_key',
    message: `${thing.name} woken by the program with the key ${key.name}`,
    metadata: { service_id: thing.id },
    ipAddress
  });
}

/** The ports whose things this device is to wake, for the answer to its heartbeat. Told once. By a key, by an administrator (ADR 0093), or in Telegram (ADR 0103). */
async function askedOf({ id, node_capabilities: capabilities }) {
  if (!isPostgres() || !(capabilities || []).includes(HomeNetwork.WAKE_NOW_CAPABILITY)) return [];
  const { rows } = await getPgPool().query(
    `WITH asked AS (
       SELECT k.id, k.wake_asked_at > NOW() - make_interval(secs => $2) AND k.ended_at IS NULL AS fresh, s.port
         FROM connect_keys k JOIN services s ON s.id = k.wake_service_id
        WHERE k.wake_asked_at IS NOT NULL AND s.node_id = $1 AND s.lan_host IS NOT NULL AND s.wake
        LIMIT ${AT_ONCE} FOR UPDATE OF k)
     UPDATE connect_keys k SET wake_asked_at = NULL FROM asked WHERE k.id = asked.id RETURNING asked.port, asked.fresh`,
    [id, WAIT_SECONDS]
  );
  const { rows: looked } = await getPgPool().query(
    `WITH asked AS (
       SELECT c.id, (c.found->>'wake_asked_at')::timestamptz > NOW() - make_interval(secs => $2) AS fresh, s.port
         FROM service_checks c JOIN services s ON s.id = c.service_id
        WHERE c.found->>'wake_asked_at' <> 'told' AND c.node_id = $1 AND s.node_id = $1 AND s.lan_host IS NOT NULL AND s.wake
        LIMIT $3 FOR UPDATE OF c)
     UPDATE service_checks c SET found = c.found || '{"wake_asked_at": "told"}' FROM asked WHERE c.id = asked.id
     RETURNING asked.port, asked.fresh`,
    [id, WAIT_SECONDS, AT_ONCE - rows.length]
  );
  const { rows: confirmed } = await getPgPool().query(
    `WITH asked AS (
       SELECT o.id, o.confirmed_at > NOW() - make_interval(secs => $2) AS fresh, s.port
         FROM bot_orders o JOIN services s ON s.id = o.service_id
        WHERE o.confirmed_at IS NOT NULL AND o.told_at IS NULL AND s.node_id = $1 AND s.lan_host IS NOT NULL AND s.wake
        LIMIT $3 FOR UPDATE OF o)
     UPDATE bot_orders o SET told_at = NOW() FROM asked WHERE o.id = asked.id RETURNING asked.port, asked.fresh`,
    [id, WAIT_SECONDS, Math.max(0, AT_ONCE - rows.length - looked.length)]
  );
  return [...new Set([...rows, ...looked, ...confirmed].filter((r) => r.fresh).map((r) => r.port))];
}

module.exports = { WAIT_SECONDS, able, ask, askedOf, computers };
