'use strict';

/**
 * What an app device says about its own connection (ADR 0040 addendum part C, ADR 0032 addendum).
 *
 * The app's node reports `client_transport` on its heartbeat: the method it uses now (direct UDP or
 * the relay), since when, why it left UDP, and whether the exit it chose answers. This is the
 * device's own word. It is checked against closed lists, stored with the time it was said, shown to
 * the device's owner and to administrators, and never used to decide what a device may do: no
 * route, policy, netmap or credential decision reads it.
 */

const { getPgPool } = require('../db/index');
const NodeLive = require('./NodeLive');

const METHODS = Object.freeze(['udp', 'relay']);
const UDP_FAILED_REASONS = Object.freeze(['no_handshake', 'went_quiet', 'not_allowed', 'error']);
const EXIT_STATES = Object.freeze(['waiting', 'active', 'answering', 'not_answering']);

// The app beats every 15 s: six beats of silence and its last words are not its state any more.
const FRESH_SECONDS = 90;
// A method that began in the future is a wrong clock; five seconds of skew is allowed.
const FUTURE_SKEW_SECONDS = 5;

const ADMIN_ROLES = ['owner', 'admin', 'network_admin'];

/**
 * The report as stored, or null when it is not a usable one. Strict: an unknown value anywhere makes
 * the whole report unusable, and nothing is coerced or truncated into a valid one.
 */
function sanitize(report, nowMs = Date.now()) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  if (!METHODS.includes(report.method)) return null;
  const since = report.since_unix;
  if (!Number.isSafeInteger(since) || since < 0 || since * 1000 > nowMs + FUTURE_SKEW_SECONDS * 1000) return null;
  let reason = null;
  if (report.udp_failed_reason !== undefined && report.udp_failed_reason !== null && report.udp_failed_reason !== '') {
    if (!UDP_FAILED_REASONS.includes(report.udp_failed_reason)) return null;
    // A device on UDP has no reason to have left it.
    reason = report.method === 'relay' ? report.udp_failed_reason : null;
  }
  let exit = null;
  if (report.exit_state !== undefined && report.exit_state !== null && report.exit_state !== '') {
    if (!EXIT_STATES.includes(report.exit_state)) return null;
    exit = report.exit_state;
  }
  return { method: report.method, since, reason, exit };
}

/**
 * Store a node's own report and announce the change. Called only for a heartbeat that the node's own
 * credential signed. `node:updated` goes out when what is shown changed (method, reason, exit state),
 * or when the report comes back after having gone stale; a repeat of the same report announces nothing.
 * Returns true when it stored one.
 */
async function record(nodeId, report, client = null, nowMs = Date.now()) {
  const clean = sanitize(report, nowMs);
  if (!clean) return false;
  const result = await (client || getPgPool()).query(
    `UPDATE nodes n SET
            client_transport_method = $2,
            client_transport_since = to_timestamp($3),
            client_udp_failed_reason = $4,
            client_exit_state = $5,
            client_transport_reported_at = to_timestamp($6::float8 / 1000.0)
       FROM (SELECT id, client_transport_method AS m, client_udp_failed_reason AS r,
                    client_exit_state AS e, client_transport_reported_at AS at
               FROM nodes WHERE id = $1 FOR UPDATE) o
      WHERE n.id = o.id
      RETURNING (o.m IS DISTINCT FROM $2 OR o.r IS DISTINCT FROM $4 OR o.e IS DISTINCT FROM $5
                 OR o.at IS NULL OR o.at < to_timestamp(($6::float8 / 1000.0) - $7)) AS changed`,
    [nodeId, clean.method, clean.since, clean.reason, clean.exit, nowMs, FRESH_SECONDS]
  );
  if (result.rowCount === 0) return false;
  if (result.rows[0].changed) NodeLive.notifyNodeUpdated(nodeId);
  return true;
}

/**
 * What the API shows of a stored report, or null: nothing reported, or reported too long ago to be
 * the state now.
 */
function view(row, nowMs = Date.now()) {
  if (!row || !row.client_transport_method || !row.client_transport_reported_at) return null;
  const reportedAt = new Date(row.client_transport_reported_at).getTime();
  if (!Number.isFinite(reportedAt) || nowMs - reportedAt > FRESH_SECONDS * 1000) return null;
  return {
    method: row.client_transport_method,
    since: row.client_transport_since ? new Date(row.client_transport_since).toISOString() : null,
    udp_failed_reason: row.client_udp_failed_reason || null,
    exit_state: row.client_exit_state || null,
    reported_at: new Date(reportedAt).toISOString()
  };
}

/** The device's owner and the people who run its organisation; not an auditor, a viewer or a colleague. */
function canSee(user, row) {
  if (!user || !row) return false;
  if (user.role === 'super-admin') return true;
  if (row.user_id && user.id && row.user_id === user.id) return true;
  const sameOrg = (user.organization_id || 'org-default') === (row.organization_id || 'org-default');
  return sameOrg && ADMIN_ROLES.includes(user.org_role || user.role);
}

module.exports = { sanitize, record, view, canSee, FRESH_SECONDS, METHODS, UDP_FAILED_REASONS, EXIT_STATES };
