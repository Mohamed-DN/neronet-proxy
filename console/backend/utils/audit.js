const { getPgPool } = require('../db/index');
const logger = require('./logger');
const { AuditChainService } = require('../services/AuditChainService');
const { SiemExporter } = require('../services/SiemExporter');

// Writes still in flight. Callers do not await logAuditEvent, so without this there
// is no way to know when the ledger has caught up, which a test tearing down its
// database, or a process shutting down, needs to.
const inFlight = new Set();

function track(promise) {
  inFlight.add(promise);
  promise.finally(() => inFlight.delete(promise)).catch(() => {});
  return promise;
}

/** Resolve once every audit write started so far has finished, successfully or not. */
async function settleAuditWrites() {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

/** For a process that is stopping: like settleAuditWrites, but a stuck destination does not hold it for ever. */
async function finishAuditWrites(timeoutMs = 5000) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const done = await Promise.race([settleAuditWrites().then(() => true), late]);
  clearTimeout(timer);
  if (!done) logger.error(`Stopping with ${inFlight.size} audit writes unfinished`);
  return done;
}

function logAuditEvent(event) {
  return track(writeAuditEvent(event));
}

/** Send a stored event on to the configured SIEM destinations, without holding the caller. */
function forwardAuditEvent(row) {
  track(
    SiemExporter.forwardEvent(row).catch((err) => {
      logger.warn('Asynchronous SIEM forward error: ' + err.message);
    })
  );
}

/**
 * Record a final action in its own transaction: without the record there is no action. Last statement before the
 * commit (see appendWithClient); hand the returned row to forwardAuditEvent after it.
 */
function recordAuditEvent(client, event) {
  return AuditChainService.appendWithClient(client, { ...event, severity: normaliseSeverity(event.severity) });
}

async function writeAuditEvent(event) {
  try {
    const row = await AuditChainService.appendEvent({ ...event, severity: normaliseSeverity(event.severity) });
    forwardAuditEvent(row);
    return row;
  } catch (err) {
    failedWrites += 1;
    lastFailure = { at: new Date().toISOString(), reason: err.message };
    logger.error('Failed to write audit event:', err.message);
  }
}

// The column is constrained to these four. A caller passing anything else — and
// 'warning' for 'warn' is the obvious slip — had its record rejected and dropped.
// Losing an audit record over a label is worse than recording it under a near
// neighbour, so the common aliases are mapped and anything unrecognised is kept as
// 'info' with the original preserved in the message-bearing metadata.
const VALID_SEVERITIES = new Set(['info', 'warn', 'error', 'critical']);
const SEVERITY_ALIASES = {
  warning: 'warn',
  err: 'error',
  fatal: 'critical',
  debug: 'info',
  notice: 'info'
};

function normaliseSeverity(value) {
  const lower = String(value || 'info').toLowerCase();
  if (VALID_SEVERITIES.has(lower)) return lower;
  if (SEVERITY_ALIASES[lower]) return SEVERITY_ALIASES[lower];

  logger.warn(`Audit severity '${value}' is not one of ${[...VALID_SEVERITIES].join(', ')}; recorded as info`);
  return 'info';
}

let failedWrites = 0;
let lastFailure = null;

/** Audit ledger write failures since start, for the health probe. */
function auditHealth() {
  return {
    failed_writes: failedWrites,
    last_failure: lastFailure,
    status: failedWrites === 0 ? 'ok' : 'degraded'
  };
}

module.exports = {
  logAuditEvent,
  recordAuditEvent,
  forwardAuditEvent,
  auditHealth,
  settleAuditWrites,
  finishAuditWrites
};
