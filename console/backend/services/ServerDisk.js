/**
 * How much room is left on the disk of this server (ADR 0056). When it is full the database writes nothing any more:
 * nobody signs in, no device joins and no change is kept, while everything still looks as if it ran. So whoever runs the
 * platform is told before.
 *
 * Measured in the folder where this program keeps its data. With the files of the server that is the disk of the
 * database too. A database on another machine is not seen.
 */
const fs = require('fs');
const path = require('path');
const { getPgPool, isPostgres } = require('../db/index');
const logger = require('../utils/logger');

const GIB = 2 ** 30;
/** An update downloads about 1 GiB beside what is there, and a backup needs room as well. */
const LOW = 3 * GIB;
const FULL = 1 * GIB;
/** A little more than the limit is needed to be fine again, or a disk that hovers there would ring all day. */
const BACK = 1.2;
const EVERY_MS = 60_000;

let measure = () => fs.promises.statfs(process.env.SOVEREIGN_DATA_DIR || path.join(__dirname, '..'));

function levelOf(free, total, before) {
  // A small disk that was made so on purpose is not full from the first day.
  const under = (limit, was) => free < Math.min(limit, total / 5) * (was ? BACK : 1);
  if (under(FULL, before === 'full')) return 'full';
  return under(LOW, before === 'low' || before === 'full') ? 'low' : 'fine';
}

async function look() {
  if (!isPostgres()) return;
  const { bavail, blocks, bsize } = await measure();
  const [free, total] = [bavail * bsize, blocks * bsize];
  if (!(total > 0)) return;
  const pool = getPgPool();
  const { rows } = await pool.query('SELECT level FROM server_disk');
  const level = levelOf(free, total, rows[0]?.level);
  await pool.query(
    `INSERT INTO server_disk AS d (free_bytes, total_bytes, level) VALUES ($1, $2, $3)
     ON CONFLICT (only_row) DO UPDATE SET free_bytes = $1, total_bytes = $2, level = $3, measured_at = NOW(),
       since = CASE WHEN d.level = $3 THEN d.since ELSE NOW() END`,
    [free, total, level]
  );
}

/** What the console shows to whoever runs the platform; null while there is room enough. */
async function trouble() {
  if (!isPostgres()) return null;
  const { rows } = await getPgPool().query(
    `SELECT level, free_bytes::float8 AS free_bytes, total_bytes::float8 AS total_bytes FROM server_disk
      WHERE level <> 'fine' AND measured_at > NOW() - INTERVAL '10 minutes'`
  );
  return rows[0] || null;
}

let timer = null;
function start() {
  if (timer || !isPostgres()) return;
  const once = () => look().catch((err) => logger.warn(`[DISK] the room left cannot be measured: ${err.message}`));
  timer = setInterval(once, EVERY_MS);
  timer.unref();
  once();
}

module.exports = {
  look,
  trouble,
  start,
  /** For tests. */
  levelOf,
  setMeasure: (fn) => {
    measure = fn;
  }
};
