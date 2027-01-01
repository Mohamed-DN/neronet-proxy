/**
 * What the server remembers about people and devices, and for how long (ADR 0052).
 *
 * The history is one signed chain for the whole server, so its two settings belong to whoever runs the server, and so
 * does the one that hides the past of the devices on the map (ADR 0094). The rest has fixed terms, below, and everybody
 * who can sign in may read them.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { AuditChainService } = require('./AuditChainService');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');

const HISTORY_DAYS = [30, 90, 365];
/** Of an ended session, kept so that a token that comes back is still known. */
const SESSION_DAYS = 1;
const REQUEST_DAYS = 90;
const LOCATION_DAYS = 30;

/** Rows nobody needs once their time is over. Removing them is safe from every instance at once. */
const EXPIRED = [
  // The refresh tokens, with the address they were issued to, go with their session.
  `DELETE FROM console_sessions WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  `DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  `DELETE FROM console_browser_contexts WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  `DELETE FROM console_mfa_challenges WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  // An hour more, for a database whose clock is ahead of the server's: until then the same answer could come again.
  "DELETE FROM passkey_questions_used WHERE expires_at < NOW() - INTERVAL '1 hour'",
  `DELETE FROM access_token_revocations WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  `DELETE FROM probe_requests WHERE expires_at < NOW() - INTERVAL '${SESSION_DAYS} days'`,
  // An invitation holds an e-mail address.
  `DELETE FROM invitations WHERE LEAST(expires_at, used_at, revoked_at) < NOW() - INTERVAL '${REQUEST_DAYS} days'`,
  `DELETE FROM service_requests WHERE status <> 'pending' AND COALESCE(decided_at, created_at) < NOW() - INTERVAL '${REQUEST_DAYS} days'`,
  `DELETE FROM open_requests WHERE status <> 'pending' AND COALESCE(decided_at, created_at) < NOW() - INTERVAL '${REQUEST_DAYS} days'`,
  `DELETE FROM node_telemetry_history WHERE recorded_at < NOW() - INTERVAL '${LOCATION_DAYS} days'`
];

async function settings(client = getPgPool()) {
  const { rows } = await client.query(
    `SELECT history_days, record_addresses, show_past, EXTRACT(EPOCH FROM past_since)::float8 AS past_since
       FROM privacy_settings`
  );
  return rows[0] || { history_days: null, record_addresses: true, show_past: true, past_since: null };
}

const onHold = async () =>
  (await getPgPool().query('SELECT 1 FROM organization_legal_holds WHERE active LIMIT 1')).rowCount > 0;

/** What the page shows. `serverWide` adds what only the person who runs the server may know. */
async function overview({ serverWide }) {
  const pool = getPgPool();
  const { history_days: historyDays, record_addresses: recordAddresses, show_past: showPast } = await settings();
  const answer = {
    history_days: historyDays,
    record_addresses: recordAddresses,
    show_past: showPast,
    may_change: serverWide,
    keeps: {
      sessions_days: SESSION_DAYS,
      apps_days: require('./AppAuthService').ENDED_APP_DAYS,
      requests_days: REQUEST_DAYS,
      decoys_days: require('./DecoyService').KEEP_DAYS,
      alerts_days: require('./AlertLog').KEEP_DAYS,
      traffic_days: Math.floor(require('./MetricsCollector').RETENTION_HOURS / 24)
    }
  };
  if (!serverWide) return answer;
  // How many entries there are is not told: no session is shown all of them (AuditReader).
  const { rows } = await pool.query(
    `SELECT MIN(created_at) AS oldest,
            (SELECT COUNT(*)::int FROM audit_siem_destinations WHERE enabled) AS copies FROM audit_events`
  );
  return { ...answer, history: { ...rows[0], on_hold: await onHold() } };
}

/** Without `show_past`, as a page from before it sends, that one stays as it is. */
async function change(
  { history_days: historyDays, record_addresses: recordAddresses, show_past: asked },
  { actorId, username, ip }
) {
  const client = await getPgPool().connect();
  let before;
  let showPast;
  try {
    await client.query('BEGIN');
    before = (await client.query('SELECT history_days, record_addresses, show_past FROM privacy_settings FOR UPDATE'))
      .rows[0];
    showPast = asked ?? before?.show_past ?? true;
    await client.query(
      `INSERT INTO privacy_settings (history_days, record_addresses, updated_by, show_past) VALUES ($1, $2, $3, $4)
       ON CONFLICT (only_row) DO UPDATE SET history_days = $1, record_addresses = $2, updated_by = $3, updated_at = NOW(),
         -- Turned on again it shows nothing of the time when everybody read that it was off.
         past_since = CASE WHEN $4 AND NOT privacy_settings.show_past THEN NOW() ELSE privacy_settings.past_since END,
         show_past = $4`,
      [historyDays, recordAddresses, actorId, showPast]
    );
    if (!recordAddresses) {
      await client.query('UPDATE refresh_tokens SET ip_address = NULL WHERE ip_address IS NOT NULL');
      await client.query('UPDATE app_sessions SET request_ip = NULL WHERE request_ip IS NOT NULL');
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const term = (days) => (days ? `${days} days` : 'no end');
  const pastChanged = showPast !== (before?.show_past ?? true);
  await logAuditEvent({
    eventType: 'PRIVACY_CHANGED',
    organizationId: null,
    severity: 'warn',
    actorUserId: actorId,
    actorUsername: username,
    targetType: 'server',
    message:
      `History kept for ${term(historyDays)}, ${recordAddresses ? 'with' : 'without'} network addresses` +
      (pastChanged ? `; past of the devices ${showPast ? 'shown' : 'hidden'} on the map` : ''),
    ipAddress: ip,
    metadata: { before, after: { history_days: historyDays, record_addresses: recordAddresses, show_past: showPast } }
  });
}

/**
 * Removes the history past its term. Nothing goes while an organisation is under a legal hold, nor when the part to
 * remove does not verify: it would be the evidence that somebody changed it.
 */
async function shortenHistory() {
  const { history_days: days } = await settings();
  if (!days) return { removed: 0 };
  if (await onHold()) return { removed: 0, stopped: 'legal_hold' };
  return AuditChainService.removeBefore(new Date(Date.now() - days * 86_400_000));
}

async function sweep() {
  for (const statement of EXPIRED) await getPgPool().query(statement);
  const { getDistributedLeaderService } = require('./DistributedLeaderService');
  await getDistributedLeaderService().executeAsLeader('history-term', async () => {
    const { stopped, removed } = await shortenHistory();
    if (stopped) logger.warn(`[PRIVACY] old history is not removed: ${stopped}`);
    else if (removed) logger.info(`[PRIVACY] ${removed} history entries past their term removed`);
  });
}

let timer = null;

function startSweeper(intervalMs = 3_600_000) {
  if (timer || !isPostgres()) return;
  const run = () =>
    sweep().catch((err) => logger.warn(`[PRIVACY] removing what is past its term failed: ${err.message}`));
  timer = setInterval(run, intervalMs);
  timer.unref();
}

module.exports = { HISTORY_DAYS, EXPIRED, settings, overview, change, shortenHistory, sweep, startSweeper };
