'use strict';

/**
 * What was connected at each minute of a past day (ADR 0094), read from the samples of MetricsCollector.
 *
 * Only changes are sent. A device without a sample at a minute when others have one was "absent" for this reader: not
 * there yet, or with another organization or person, or in a hidden sub-network. Which of them is not said. A time
 * without any sample is a gap: the server was off or did not measure, and nothing is known of any device.
 */
const { getPgPool } = require('../db');
const { nodeVisibility } = require('./FleetVisibility');
const { sampleVisibility } = require('./ScopedMetricsHistory');

/** A day at a time; one of them has 25 hours. */
const MAX_HOURS = 25;
const SAMPLE_SECONDS = 60;
/** The timer is not exact, so a sample counts as missing only after half a minute more. */
const GAP_SECONDS = 90;

const STATE = { '+': 'on', '-': 'off', x: 'blocked', '?': 'unmeasured', ' ': 'absent' };

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/;
const seconds = (value) => (typeof value === 'string' && TIME.test(value) ? Date.parse(value) / 1000 : NaN);

/** { from, to } in Unix seconds, or null for anything that is not a window of at most MAX_HOURS. */
function readWindow(query) {
  const from = Math.floor(seconds(query.from));
  const to = Math.floor(seconds(query.to));
  return from < to && to - from <= MAX_HOURS * 3600 ? { from, to } : null;
}

/** `begin`: nothing sampled before it is read, because the past was turned off then. Like a time without samples. */
async function read(sight, scope, { from, to }, begin) {
  // Asked first: with their number at hand PostgreSQL reads a few devices by their own index and a fleet by the time.
  const visible = nodeVisibility(sight, scope);
  const ids = await getPgPool().query(
    `SELECT n.id, COALESCE(c.is_hidden, FALSE) AS hidden FROM nodes n ${visible.join} WHERE ${visible.where}
      ORDER BY n.id`,
    visible.params
  );
  const since = 'to_timestamp($1::float8)';
  const until = 'LEAST(to_timestamp($2::float8), NOW())';
  const { rows } = await getPgPool().query(
    // One sample observes the whole fleet at one time, so the ticks are few: each is found with one step in the primary
    // key. The one before the window says what the states were when it began. Devices and ticks are numbered because
    // half a million short rows sort much faster than rows with an id.
    `WITH RECURSIVE steps(at) AS (
       SELECT (SELECT s.sampled_at FROM node_metric_samples s WHERE s.sampled_at > ${since} AND s.sampled_at < ${until}
                ORDER BY s.sampled_at LIMIT 1)
       UNION ALL
       SELECT (SELECT s.sampled_at FROM node_metric_samples s WHERE s.sampled_at > steps.at AND s.sampled_at < ${until}
                ORDER BY s.sampled_at LIMIT 1)
         FROM steps WHERE steps.at IS NOT NULL
     ), ticks AS MATERIALIZED (
       SELECT at, (ROW_NUMBER() OVER (ORDER BY at))::int AS tick FROM steps WHERE at IS NOT NULL
     ), devices AS MATERIALIZED (
       SELECT n.id, n.organization_id, n.user_id, n.device_kind, u.hidden, u.device::int
         FROM UNNEST($3::text[], $4::boolean[]) WITH ORDINALITY AS u(id, hidden, device) JOIN nodes n ON n.id = u.id
     ), seen AS (
       SELECT n.device, k.tick,
              CASE WHEN s.is_quarantined THEN 'x' WHEN n.device_kind = 'profile' AND s.handshake_live IS NULL THEN '?'
                   WHEN s.is_live OR s.handshake_live THEN '+' ELSE '-' END AS sign
         FROM node_metric_samples s JOIN devices n ON n.id = s.node_id JOIN ticks k ON k.at = s.sampled_at
        WHERE s.sampled_at > ${since} AND s.sampled_at < ${until} AND ${sampleVisibility(sight, 'n.hidden')}
     ), beside AS (
       SELECT device, tick, sign, LAG(tick) OVER w AS prior_tick, LAG(sign) OVER w AS prior, LEAD(tick) OVER w AS next_tick
         FROM seen WINDOW w AS (PARTITION BY device ORDER BY tick)
     ), edges AS MATERIALIZED (
       SELECT * FROM beside
        WHERE prior IS DISTINCT FROM sign OR prior_tick <> tick - 1 OR next_tick IS DISTINCT FROM tick + 1
     ), changes AS (
       SELECT device, tick, sign FROM edges WHERE prior IS DISTINCT FROM sign OR prior_tick <> tick - 1
       UNION ALL
       SELECT device, tick + 1, ' ' FROM edges WHERE next_tick IS DISTINCT FROM tick + 1
     )
     SELECT EXTRACT(EPOCH FROM NOW())::float8 AS now,
            (SELECT JSON_AGG(FLOOR(EXTRACT(EPOCH FROM at))::bigint ORDER BY at) FROM ticks) AS ticks,
            (SELECT JSON_AGG(JSON_BUILD_ARRAY(n.id, FLOOR(EXTRACT(EPOCH FROM k.at))::bigint, c.sign) ORDER BY c.device, c.tick)
               FROM changes c JOIN devices n ON n.device = c.device JOIN ticks k ON k.tick = c.tick) AS changes`,
    [Math.max(from - GAP_SECONDS, begin ?? 0), to, ids.rows.map(({ id }) => id), ids.rows.map(({ hidden }) => hidden)]
  );
  const [{ now, ticks, changes }] = rows;
  return {
    now: Math.floor(now),
    from,
    to,
    gaps: gapsBetween(ticks || [], from, Math.min(to, Math.floor(now))),
    devices: changesByDevice(changes || [], from, (ticks || [])[0])
  };
}

/** [[from, to], ...]: a sample speaks for its own minute. */
function gapsBetween(ticks, from, until) {
  const gaps = [];
  let known = from;
  for (const at of [...ticks, null]) {
    const next = at ?? until;
    if (next - known > GAP_SECONDS - SAMPLE_SECONDS) gaps.push([known, next]);
    if (at !== null) known = Math.max(from, at + SAMPLE_SECONDS);
  }
  return gaps;
}

/** [{ id, states: [[time, state], ...] }]: the first is the state at `from`, the others are changes. */
function changesByDevice(changes, from, firstTick) {
  const devices = new Map();
  for (const [id, at, sign] of changes) {
    const states = devices.get(id) ?? [[from, 'absent']];
    devices.set(id, states);
    // What the first sample found was so before it, as far as anybody knows.
    if (at <= from || at === firstTick) states[0] = [from, STATE[sign]];
    else states.push([at, STATE[sign]]);
  }
  return [...devices].map(([id, states]) => ({ id, states }));
}

module.exports = { MAX_HOURS, readWindow, read };
