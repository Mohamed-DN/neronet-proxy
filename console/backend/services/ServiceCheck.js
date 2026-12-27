/**
 * Why a service does not open (ADR 0079), for the person who may use it: is one of their devices connected, are they let in,
 * is the computer on, does the program answer. The first three are known here. The last one the computer itself looks up,
 * asked with the answer to its next heartbeat.
 *
 * The person learns nothing about what they were not given: a service without an access answers like one that is not there,
 * and that a rule keeps them out is said without the rule.
 *
 * An administrator can ask the same about somebody else (ADR 0093). What they are told more comes from ServiceWay. The
 * row is theirs, and stays with them: it is never sent.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const ServiceWay = require('./ServiceWay');
const WholeNetwork = require('./WholeNetwork');
const { NONE, EVERYTHING, hiddenNode } = require('./HiddenGroups');

const CAPABILITY = 'service-check-v1';
/** A computer beats every 15 seconds. */
const WAIT_SECONDS = 25;
const PER_MINUTE = 10;
/** As many as a node takes from one answer. */
const AT_ONCE = 8;
const KEPT_DAYS = 7;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** 'connected', 'away' when none of the person's devices is, or 'unknown' when none is known to be theirs. */
async function theirDevices(organizationId, userId) {
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const own = [...people].filter(([, p]) => p.person_id === userId).map(([id]) => id);
  if (own.length === 0) return 'unknown';
  const { rows } = await getPgPool().query(
    'SELECT id, device_kind, last_handshake_at, last_heartbeat FROM nodes WHERE id = ANY($1)',
    [own]
  );
  const heard = await ServiceWay.heardOf(rows);
  return [...heard.values()].some((n) => n.connected) ? 'connected' : 'away';
}

/** What is kept for the server alone: what the answer was worked out for (`as_root`, `sight`), and the wish to wake. */
const shown = ({ found: { as_root, sight, wake_asked_at, ...found }, ...row }) => ({
  id: row.id,
  ...found,
  program:
    row.program === 'asked' && Date.now() - new Date(row.created_at) > WAIT_SECONDS * 1000 ? 'unknown' : row.program
});

/** One change of what a person asks at a time. */
async function inTurn(userId, work) {
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('service-checks'), hashtext($1))", [userId]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function requireRoom(client, userId) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n FROM service_checks WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 minute'`,
    [userId]
  );
  if (rows[0].n >= PER_MINUTE) throw refuse(429, 'too_many_checks', 'too many checks; wait a minute');
}

async function start(organizationId, serviceId, userId) {
  await requireRoom(getPgPool(), userId);
  const { services } = await require('./ServiceAccess').listFor(organizationId, userId);
  const service = services.find((s) => s.id === serviceId && s.granted);
  if (!service) throw refuse(404, 'no_such_service', 'no such service');
  return look(serviceId, userId, async () => ({
    device: await theirDevices(organizationId, userId),
    allowed: service.available,
    ...(service.reason && { reason: service.reason })
  }));
}

/** The same for another person, asked by an administrator: `actor` says who that is and what they may know of. */
async function startFor(organizationId, serviceId, personId, { actorId, sight }) {
  await requireRoom(getPgPool(), actorId);
  const way = await ServiceWay.find(organizationId, serviceId, personId, { sight });
  // Kept with the answer of an opened session: it may show more than another session is to read.
  const opened = sight !== NONE && { as_root: true, ...(sight !== EVERYTHING && { sight }) };
  return look(serviceId, actorId, () => ({ ...way, ...opened }));
}

/** The half that is the same for both: the computer, and the question for it. `about` is what is known of the person. */
async function look(serviceId, userId, about) {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.name, n.last_heartbeat, n.node_capabilities, (n.is_quarantined OR n.admission_hold IS NOT NULL) AS held, s.port, s.protocol, s.lan_state FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = $1`,
    [serviceId]
  );
  const host = rows[0];
  if (!host) throw refuse(404, 'no_such_service', 'no such service');
  const at = (await WholeNetwork.lastHeard([host])).get(host.id);
  // One that is kept out may be on, but it carries nothing and gets nothing to do.
  const on = !host.held && Date.now() - at < WholeNetwork.GONE_AFTER_MS;
  const looks = on && host.port && host.protocol === 'TCP' && (host.node_capabilities || []).includes(CAPABILITY);
  const { computer, ...rest } = await about();
  const found = {
    ...rest,
    computer: {
      ...computer,
      name: host.name,
      on,
      ...(host.held ? { held: true } : !on && at > 0 && { since: new Date(at).toISOString() })
    }
  };
  const check = await inTurn(userId, async (client) => {
    await requireRoom(client, userId); // again: many can come together
    return client.query(
      `INSERT INTO service_checks (id, service_id, user_id, node_id, port, found, program)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        `chk-${crypto.randomBytes(8).toString('hex')}`,
        serviceId,
        userId,
        host.id,
        host.port,
        JSON.stringify(found),
        looks ? 'asked' : 'unknown'
      ]
    );
  });
  return shown(check.rows[0]);
}

const own = async (organizationId, serviceId, checkId, userId) => {
  const { rows } = await getPgPool().query(
    `SELECT c.* FROM service_checks c JOIN services s ON s.id = c.service_id
      WHERE c.id = $1 AND c.service_id = $2 AND c.user_id = $3 AND s.organization_id = $4`,
    [checkId, serviceId, userId, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_check', 'no such check');
  return rows[0];
};

/** Whether this sight may still know of every device that the answer names. */
async function namesOnlyKnown({ devices = [] }, sight) {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM nodes n WHERE n.id = ANY($1) AND ${hiddenNode('n', '$2')}`,
    [devices.map((d) => d.id), sight]
  );
  return rowCount === 0;
}

/**
 * What is known by now. An answer about somebody else is read only by who could still ask for it: an administrator, who
 * still sees the service and as much as they saw then. One of an opened session is for the same sight only.
 */
async function read(organizationId, serviceId, checkId, userId, { administers = false, sight = NONE } = {}) {
  const row = await own(organizationId, serviceId, checkId, userId);
  if (row.found.person) {
    const may =
      administers &&
      (!row.found.as_root || sight === EVERYTHING || row.found.sight === sight) &&
      (await namesOnlyKnown(row.found, sight)) &&
      (await require('./ServiceAccess').visibleOf(organizationId, sight)).has(serviceId);
    if (!may) throw refuse(404, 'no_such_check', 'no such check');
  }
  return shown(row);
}

/**
 * The computer beside the one that was asked did not answer: it is woken, as a program with a key would do it (ADR 0084).
 * Once for each look. Returns the service, for the audit trail.
 */
async function wake(organizationId, serviceId, checkId, { actorId, sight }) {
  const found = await read(organizationId, serviceId, checkId, actorId, { administers: true, sight });
  if (!found.person) throw refuse(404, 'no_such_check', 'no such check');
  const { rows } = await getPgPool().query(
    `UPDATE service_checks c SET found = c.found || jsonb_build_object('wake_asked_at', NOW()) FROM services s
      WHERE c.id = $1 AND s.id = c.service_id AND c.program = 'silent' AND NOT c.found ? 'wake_asked_at'
        AND c.found->'computer'->'wakes' = 'true' AND s.wake AND s.lan_wakes AND s.lan_host IS NOT NULL
        AND s.node_id = c.node_id
      RETURNING s.id, s.name`,
    [checkId]
  );
  if (!rows[0]) throw refuse(409, 'cannot_wake_now', 'the device beside this computer cannot wake it now');
  return rows[0];
}

/** Sends what was found to the administrators. A second time takes the place of the first. */
async function tell(organizationId, serviceId, checkId, userId) {
  const { found } = await own(organizationId, serviceId, checkId, userId);
  if (found.person) throw refuse(409, 'about_somebody_else', 'what was found about somebody else is not sent');
  await inTurn(userId, async (client) => {
    // It may have been forgotten meanwhile: then the one that was sent before stays.
    const { rowCount } = await client.query('SELECT 1 FROM service_checks WHERE id = $1 FOR UPDATE', [checkId]);
    if (rowCount === 0) throw refuse(404, 'no_such_check', 'no such check');
    await client.query(
      'DELETE FROM service_checks WHERE service_id = $1 AND user_id = $2 AND told_at IS NOT NULL AND id <> $3',
      [serviceId, userId, checkId]
    );
    await client.query('UPDATE service_checks SET told_at = COALESCE(told_at, NOW()) WHERE id = $1', [checkId]);
  });
}

/** What people sent about these services, for whoever may see the services. */
async function toldAbout(serviceIds) {
  if (serviceIds.length === 0) return [];
  const { rows } = await getPgPool().query(
    `SELECT c.*, u.username FROM service_checks c JOIN users u ON u.id = c.user_id
      WHERE c.told_at IS NOT NULL AND c.service_id = ANY($1) ORDER BY c.told_at, c.id`,
    [serviceIds]
  );
  return rows.map((row) => ({
    ...shown(row),
    service_id: row.service_id,
    user_id: row.user_id,
    username: row.username,
    told_at: row.told_at
  }));
}

/** An administrator has seen to it. */
async function settle(serviceId, checkId) {
  const { rowCount } = await getPgPool().query(
    'DELETE FROM service_checks WHERE id = $1 AND service_id = $2 AND told_at IS NOT NULL',
    [checkId, serviceId]
  );
  if (rowCount === 0) throw refuse(404, 'no_such_check', 'no such check');
}

/** The ports a node is asked to look at, for the answer to its heartbeat. Asked again at the next one if it did not answer. */
async function askedOf({ id, node_capabilities: capabilities }) {
  if (!isPostgres() || !(capabilities || []).includes(CAPABILITY)) return [];
  const { rows } = await getPgPool().query(
    `SELECT id, port FROM service_checks
      WHERE node_id = $1 AND program = 'asked' AND created_at > NOW() - make_interval(secs => $2)
      ORDER BY created_at LIMIT ${AT_ONCE}`,
    [id, WAIT_SECONDS]
  );
  return rows;
}

/** The word of the node that was asked, and of no other. */
async function answer(nodeId, checkId, answers) {
  const { rowCount } = await getPgPool().query(
    `UPDATE service_checks SET program = $3 WHERE id = $1 AND node_id = $2 AND program = 'asked'
        AND created_at > NOW() - make_interval(secs => $4)`,
    [checkId, nodeId, answers ? 'answers' : 'silent', WAIT_SECONDS]
  );
  return rowCount === 1;
}

/** What nobody sent is of no use after an hour, and what was sent is old news after a week. */
const forget = () =>
  getPgPool().query(
    `DELETE FROM service_checks
      WHERE (told_at IS NULL AND created_at < NOW() - INTERVAL '1 hour') OR told_at < NOW() - INTERVAL '${KEPT_DAYS} days'`
  );

module.exports = { CAPABILITY, start, startFor, read, wake, tell, toldAbout, settle, askedOf, answer, forget };
