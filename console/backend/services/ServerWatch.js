/**
 * The watch (ADR 0085): a device elsewhere that tells the platform's administrators when this server does not answer. It
 * gets the messages ready-made with its heartbeats, encrypted to their browsers and signed for two hours, and no key. The
 * other half is pkg/meshnode/serverwatch.go.
 */
const crypto = require('crypto');
const { getPgPool, isPostgres } = require('../db/index');
const AlertService = require('./AlertService');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const EnrollmentService = require('./EnrollmentService');
const MfaSessionService = require('./MfaSessionService');
const ServerStops = require('./ServerStops');
const WebPush = require('./WebPush');
const logger = require('../utils/logger');
const { logAuditEvent, recordAuditEvent } = require('../utils/audit');

const CAPABILITY = 'server-watch-v1';
/** What it takes a thief of the watch to be left with nothing. Every quarter of an hour the watch gets new ones. */
const TOKEN_SECONDS = 2 * 3600;
const RENEW_MS = 15 * 60_000;
/** So that a phone that was off does not hear yesterday's news. */
const KEPT_SECONDS = 6 * 3600;
const MOST = 20;
const TRIAL_MINUTES = 3;
/** The least time between two times that only the watch noticed. The watch itself keeps to an hour. */
const CALM_MINUTES = 50;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** The browsers of whoever runs the platform, the newest first; those of one person with `userId`. */
async function browsersOf(userId = null) {
  const { rows } = await getPgPool().query(
    `SELECT b.id, b.organization_id, b.subscription, b.language, b.endpoint_hash
       FROM alert_browsers b JOIN users u ON u.id = b.user_id
      WHERE b.way = 'browser' AND u.role = 'super-admin' AND (${AlertService.RUNS_IT}) AND ($1::text IS NULL OR u.id = $1)
      ORDER BY b.created_at DESC, b.id LIMIT ${MOST}`,
    [userId]
  );
  return rows;
}

async function seal(browsers, kind, topic) {
  const identity = await AlertService.openIdentity();
  const sealed = [];
  for (const browser of browsers) {
    try {
      const subscription = JSON.parse(
        await CryptoShreddingService.openForOrg(browser.organization_id, browser.subscription)
      );
      const message = { kind, count: 1, language: browser.language };
      sealed.push(
        WebPush.seal(subscription, message, identity, { ttl: KEPT_SECONDS, topic, tokenSeconds: TOKEN_SECONDS })
      );
    } catch (err) {
      logger.warn(`[WATCH] ${browser.id} cannot be told from outside: ${err.message}`);
    }
  }
  return sealed;
}

/** Which set the watch should hold. It changes with the browsers, and with time before the signatures run out. */
function versionOf(watch, browsers) {
  const of = [
    Math.floor(Date.now() / RENEW_MS),
    watch.chosen_at.getTime(),
    ...browsers.map((b) => [b.id, b.endpoint_hash, b.language].join('/'))
  ];
  return crypto.createHash('sha256').update(of.join('\n')).digest('base64url');
}

/** The watch could not reach this server and told so. Since when is what this server knows itself, not what a device says. */
async function wasTold(watch, organizationId) {
  let news = true;
  // First: whether it was off is found by the next look, and that can be a minute away.
  await ServerStops.look();
  const pool = getPgPool();
  const { rowCount: off } = await pool.query(
    'UPDATE server_stops SET told_outside = TRUE WHERE seen_by IS NULL AND back_at >= $1',
    [watch.heard_at]
  );
  if (off === 0) {
    const { rowCount: away } = await pool.query(
      `INSERT INTO server_stops (stopped_at, told_outside, seen_by)
       SELECT $1::timestamptz, TRUE, $2::text
        WHERE $1::timestamptz < NOW() - INTERVAL '${ServerStops.LONG_MINUTES} minutes'
          AND NOT EXISTS (SELECT 1 FROM server_stops
                           WHERE seen_by IS NOT NULL AND back_at > NOW() - INTERVAL '${CALM_MINUTES} minutes')
       ON CONFLICT DO NOTHING`,
      [watch.heard_at, watch.node_name]
    );
    news = away > 0;
  }
  // One that says it with every heartbeat does not fill the log.
  if (!news) return;
  logAuditEvent({
    eventType: 'SERVER_WATCH_TOLD',
    organizationId,
    severity: 'warning',
    actorUsername: watch.node_name,
    targetId: watch.node_id,
    targetType: 'node',
    message: `${watch.node_name} could not reach this server and told its administrators`
  });
}

/**
 * What goes to a device with the answer to its heartbeat: nothing for one that is not the watch, which forgets what it had.
 * `node` is the row of the device, whose own credential the heartbeat came with.
 *
 * The watch is often a gateway too. What fails here must not cost it its heartbeat, nor what it holds: with the version that it
 * reported it keeps that.
 */
async function answer(node, report) {
  if (!isPostgres() || !report) return null;
  try {
    return await orderFor(node, report);
  } catch (err) {
    logger.error(`[WATCH] ${node.id} gets nothing new: ${err.message}`);
    return report.version ? { version: report.version } : null;
  }
}

async function orderFor(node, report) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT w.*, GREATEST(0, CEIL(EXTRACT(EPOCH FROM w.quiet_until - NOW())))::int AS quiet,
            w.trial_sent IS NULL AND w.trial_asked_at > NOW() - INTERVAL '${TRIAL_MINUTES} minutes' AS on_trial
       FROM server_watch w JOIN nodes n ON n.id = w.node_id
      WHERE w.node_id = $1 AND w.ended_at IS NULL AND ${AlertService.visible}`,
    [node.id]
  );
  const watch = rows[0];
  if (!watch) return null;

  let toldHeard = Boolean(report.told);
  if (report.told && watch.heard_at) {
    try {
      await wasTold(watch, node.organization_id);
    } catch (err) {
      // It says it again with the next heartbeat. When it was heard last stays as it is for that.
      toldHeard = false;
      logger.error(`[WATCH] that ${node.id} told is not written down: ${err.message}`);
    }
  }
  const browsers = await browsersOf();
  const version = versionOf(watch, browsers);
  const tried = watch.on_trial && report.trial?.id === watch.trial_id ? report.trial : null;
  // Ready with what it holds, also when newer ones go out with this answer. Only the choice that was read.
  await pool.query(
    `UPDATE server_watch SET heard_at = CASE WHEN $6 THEN heard_at ELSE NOW() END, ready = $3, trial_sent = COALESCE($4, trial_sent),
            trial_of = COALESCE($5, trial_of) WHERE node_id = $1 AND chosen_at = $2`,
    [
      node.id,
      watch.chosen_at,
      Boolean(report.ready),
      tried?.sent ?? null,
      tried?.of ?? null,
      Boolean(report.told) && !toldHeard
    ]
  );
  return {
    version,
    ...(toldHeard && { told_heard: true }),
    ...(report.version !== version && { messages: await seal(browsers, 'server-silent', WebPush.SERVER_TOPIC) }),
    ...(watch.quiet > 0 && { quiet_seconds: Math.min(watch.quiet, 1800) }),
    ...(watch.on_trial &&
      !tried && {
        trial: {
          id: watch.trial_id,
          messages: await seal(await browsersOf(watch.trial_by), 'server-trial', 'server-trial')
        }
      })
  };
}

/** Which devices can be it, for the page: on, and not hidden. With whom each shares its way out to the Internet. */
async function candidates(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.name,
            ARRAY(SELECT m.name FROM nodes m
                   WHERE m.id <> n.id AND m.organization_id IS NOT DISTINCT FROM n.organization_id
                     AND same_home(m.endpoints, n.endpoints) AND ${AlertService.visible.replaceAll('n.', 'm.')}
                   ORDER BY m.name LIMIT 2) AS beside
       FROM nodes n
      WHERE COALESCE(n.organization_id, 'org-default') = $1 AND $2 = ANY(n.node_capabilities) AND n.admission_hold IS NULL
        AND NOT n.is_quarantined AND n.last_heartbeat > NOW() - INTERVAL '5 minutes' AND ${AlertService.visible}
      ORDER BY n.name, n.id`,
    [organizationId, CAPABILITY]
  );
  return rows;
}

async function view(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT CASE WHEN ${AlertService.visible} THEN COALESCE(n.name, w.node_name) END AS name, w.node_id, w.chosen_at,
            CASE WHEN w.node_id IS NULL OR w.ended_at IS NOT NULL OR NOT ${AlertService.visible} THEN 'ended'
                 WHEN COALESCE(w.heard_at, w.chosen_at) < NOW() - INTERVAL '2 minutes' THEN 'silent'
                 WHEN w.ready THEN 'ready' ELSE 'preparing' END AS state,
            CASE WHEN w.trial_id IS NOT NULL THEN jsonb_build_object('sent', w.trial_sent, 'of', w.trial_of, 'waiting',
                 w.trial_sent IS NULL AND w.trial_asked_at > NOW() - INTERVAL '${TRIAL_MINUTES} minutes') END AS trial
       FROM server_watch w LEFT JOIN nodes n ON n.id = w.node_id`
  );
  return {
    watch: rows[0] ?? null,
    devices: await candidates(organizationId),
    anybody_hears: await AlertService.platformHears('browser')
  };
}

/** For the overview: whether there is one, and whether it is one no more without anybody having turned it off. */
async function brief() {
  if (!isPostgres()) return null;
  const { rows } = await getPgPool().query('SELECT node_id IS NULL OR ended_at IS NOT NULL AS ended FROM server_watch');
  return rows[0] ?? null;
}

/** Makes a device the watch. The caller's own password was checked before; the second factor is spent here. */
async function choose(organizationId, nodeId, actor, { proof, ipAddress }) {
  const prepared = await MfaSessionService.prepareFreshProof(actor.id);
  await EnrollmentService.transaction(async (client) => {
    const { rows: people } = await client.query('SELECT role, status FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    if (people[0]?.role !== 'super-admin' || people[0].status !== 'active') {
      throw refuse(403, 'administrators_only', 'Only an administrator of the platform can do this');
    }
    const shown = await MfaSessionService.applyFreshProof(client, actor.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
    const { rows } = await client.query(
      `SELECT n.id, n.name FROM nodes n
        WHERE n.id = $1 AND COALESCE(n.organization_id, 'org-default') = $2 AND $3 = ANY(n.node_capabilities)
          AND n.admission_hold IS NULL AND NOT n.is_quarantined AND ${AlertService.visible} FOR UPDATE OF n`,
      [nodeId, organizationId, CAPABILITY]
    );
    if (rows.length === 0) throw refuse(409, 'cannot_watch', 'this device cannot watch the server');
    // Two administrators at once: the later choice stands.
    await client.query('LOCK TABLE server_watch IN SHARE ROW EXCLUSIVE MODE');
    await client.query('DELETE FROM server_watch');
    await client.query('INSERT INTO server_watch (node_id, node_name) VALUES ($1, $2)', [
      rows[0].id,
      rows[0].name || rows[0].id
    ]);
    await recordAuditEvent(client, {
      eventType: 'SERVER_WATCH_CHOSEN',
      organizationId,
      severity: 'warning',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: rows[0].id,
      targetType: 'node',
      message: `${rows[0].name || rows[0].id} tells the administrators when this server does not answer`,
      ipAddress
    });
  });
}

const audit = (organizationId, eventType, watch, actor, ipAddress, message) =>
  logAuditEvent({
    eventType,
    organizationId,
    severity: 'info',
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetId: watch.node_id || watch.node_name,
    targetType: 'node',
    message,
    ipAddress
  });

async function turnOff(organizationId, actor, ipAddress) {
  const { rows } = await getPgPool().query('DELETE FROM server_watch RETURNING node_id, node_name');
  if (!rows[0]) throw refuse(404, 'no_watch', 'no device watches the server');
  const message = `${rows[0].node_name} no longer watches the server`;
  await audit(organizationId, 'SERVER_WATCH_OFF', rows[0], actor, ipAddress, message);
}

/** Has the watch send a message to the caller's own browsers, the way the real one would go. */
async function askTrial(organizationId, actor, ipAddress) {
  if ((await browsersOf(actor.id)).length === 0) {
    throw refuse(409, 'nobody_to_tell', 'alerts are turned on in no browser of yours');
  }
  const { rows } = await getPgPool().query(
    `UPDATE server_watch SET trial_id = $1, trial_by = $2, trial_asked_at = NOW(), trial_sent = NULL, trial_of = NULL
      WHERE node_id IS NOT NULL AND ended_at IS NULL
        AND (trial_asked_at IS NULL OR trial_asked_at < NOW() - INTERVAL '20 seconds') RETURNING node_id, node_name`,
    [crypto.randomBytes(12).toString('base64url'), actor.id]
  );
  if (!rows[0]) throw refuse(409, 'no_trial_now', 'no device can try it now');
  const message = `${rows[0].node_name} tries to tell ${actor.username}`;
  await audit(organizationId, 'SERVER_WATCH_TRIAL', rows[0], actor, ipAddress, message);
}

/** This server is about to stop on purpose. Answers whether the watch heard of it, null when there is none. */
async function stopOnPurpose({ waitMs = 40_000, everyMs = 1000 } = {}) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `UPDATE server_watch SET quiet_until = NOW() + INTERVAL '30 minutes'
      WHERE node_id IS NOT NULL AND ended_at IS NULL AND heard_at > NOW() - INTERVAL '1 minute' RETURNING heard_at::text`
  );
  if (!rows[0]) return null;
  for (const end = Date.now() + waitMs; Date.now() < end; ) {
    await new Promise((resolve) => setTimeout(resolve, everyMs));
    const heard = await pool.query('SELECT 1 FROM server_watch WHERE heard_at > $1', [rows[0].heard_at]);
    if (heard.rowCount > 0) return true;
  }
  return false;
}

/** It runs again: from here on silence is news. */
function startSweeper() {
  if (!isPostgres()) return;
  getPgPool()
    .query('UPDATE server_watch SET quiet_until = NULL WHERE quiet_until IS NOT NULL')
    .catch((err) => logger.warn(`[WATCH] the end of a stop on purpose is not written down: ${err.message}`));
}

module.exports = { CAPABILITY, answer, view, brief, choose, turnOff, askTrial, stopOnPurpose, startSweeper };
