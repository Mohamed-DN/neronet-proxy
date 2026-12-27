// `neronet-backup settle-db`, as restore.sh and the guide run it, on the database of this test. Needs psql.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const SHARE = path.join(__dirname, '../../../../docker/backup');

/** What it printed, or null where there is no psql. */
function settle(...args) {
  const url = new URL(process.env.DATABASE_URL);
  try {
    return execFileSync('sh', [path.join(SHARE, 'neronet-backup.sh'), 'settle-db', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH,
        NERONET_BACKUP_SHARE: SHARE,
        PGHOST: url.hostname,
        PGPORT: url.port || '5432',
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: url.pathname.slice(1)
      }
    });
  } catch (err) {
    if (/not found/.test(String(err.stderr))) return null;
    throw err;
  }
}

module.exports = { settle };
