/**
 * When this server was off (ADR 0056). It cannot say so while it is, so it writes down every minute that it runs, and a
 * long gap is found at the next start: after a power cut, a computer that slept, or a database that did not answer.
 */
const { getPgPool, isPostgres } = require('../db/index');
const AlertService = require('./AlertService');
const logger = require('../utils/logger');

const EVERY_MS = 60_000;
/** Shorter ones are updates and restarts, which nobody has to hear about. */
const LONG_MINUTES = 5;

async function look() {
  if (!isPostgres()) return;
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    // Two instances that start together: the second waits here, and finds no gap.
    await client.query('INSERT INTO server_alive DEFAULT VALUES ON CONFLICT (only_row) DO NOTHING');
    const { rows } = await client.query(
      `SELECT seen_at::text, seen_at < NOW() - INTERVAL '${LONG_MINUTES} minutes' AS long FROM server_alive FOR UPDATE`
    );
    await client.query('UPDATE server_alive SET seen_at = clock_timestamp()');
    if (rows[0].long) {
      // The power often goes again before all is back. That is one time off, and told once.
      const { rowCount } = await client.query(
        `UPDATE server_stops SET back_at = NOW()
          WHERE seen_by IS NULL AND back_at BETWEEN $1::timestamptz - INTERVAL '${AlertService.SILENT_MINUTES} minutes' AND $1::timestamptz`,
        [rows[0].seen_at]
      );
      if (rowCount === 0) {
        await client.query('INSERT INTO server_stops (stopped_at) VALUES ($1) ON CONFLICT DO NOTHING', [
          rows[0].seen_at
        ]);
      }
      await client.query("DELETE FROM server_stops WHERE back_at < NOW() - INTERVAL '90 days'");
      AlertService.settleAgain();
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The last time off of the past day, for whoever runs the platform; null when there was none. With `seen_by` it was on, and that device elsewhere could not reach it (ServerWatch.js). */
async function last() {
  if (!isPostgres()) return null;
  const { rows } = await getPgPool().query(
    `SELECT stopped_at, back_at, seen_by FROM server_stops WHERE back_at > NOW() - INTERVAL '1 day' ORDER BY back_at DESC LIMIT 1`
  );
  return rows[0] || null;
}

let timer = null;
function start() {
  if (timer || !isPostgres()) return;
  const once = () => look().catch((err) => logger.warn(`[STOPS] cannot be written down: ${err.message}`));
  timer = setInterval(once, EVERY_MS);
  timer.unref();
  once();
}

module.exports = { LONG_MINUTES, look, last, start };
