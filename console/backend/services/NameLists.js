/**
 * The lists of names that a gateway does not answer (ADR 0072). This server fetches them once a day for everybody, while
 * somebody uses them, and gateways fetch them here: whoever publishes them sees this server and no device, and never what
 * anybody asked for.
 *
 * They are the work of HaGeZi (GPL-3.0) and are not part of NeroNet: they are fetched as they are published.
 */
const crypto = require('crypto');
const { promisify } = require('util');
const gzip = promisify(require('zlib').gzip);
const { getPgPool } = require('../db/index');
const { readAnswer } = require('../utils/readAnswer');
const logger = require('../utils/logger');

const PUBLISHED = 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard';
const LISTS = {
  ads: 'light-onlydomains.txt',
  ads_strict: 'pro-onlydomains.txt',
  danger: 'tif.medium-onlydomains.txt'
};
/** Either of these is enough. A device goes on with the one it has until the other one is here. */
const EITHER = ['ads', 'ads_strict'];
const TIMEOUT_MS = 60_000;
const MAX_TEXT = 32 * 1024 * 1024;
const MAX_ENTRIES = 1_000_000; // a gateway holds three million, and there are three lists
/** Fewer than this is no list but a page that says something else. */
const MIN_ENTRIES = 1000;

const source = () => (process.env.SOVEREIGN_NAME_LISTS || PUBLISHED).replace(/\/+$/, '');

const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;
/** Whether a text is a name of at least two labels: one alone would take a whole ending away. */
const isName = (name) => name.length <= 253 && name.includes('.') && name.split('.').every((l) => LABEL.test(l));

/** The names of a published list, in one order. */
function namesIn(text) {
  const names = new Set();
  for (const line of text.split('\n')) {
    const name = line.trim().toLowerCase();
    if (name && name[0] !== '#' && isName(name)) names.add(name);
  }
  return [...names].sort();
}

/** Fetches one list. Null when it is the one we have. */
async function get(id, etag) {
  const res = await fetch(`${source()}/${LISTS[id]}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: etag ? { 'If-None-Match': etag } : {}
  });
  if (res.status === 304 && etag) return null;
  if (!res.ok) throw new Error(`the answer was ${res.status}`);
  const names = namesIn(await readAnswer(res, MAX_TEXT));
  if (names.length < MIN_ENTRIES || names.length > MAX_ENTRIES) throw new Error(`it has ${names.length} names`);
  // Devices skip lines that start with #. Whoever finds the file can read whose work it is.
  const about = [
    'From https://github.com/hagezi/dns-blocklists',
    'By HaGeZi, under the GPL-3.0, https://www.gnu.org/licenses/gpl-3.0.html',
    'Changed by NeroNet: the names are sorted, and other lines left out'
  ];
  const text = Buffer.from([...about.map((line) => `# ${line}`), ...names, ''].join('\n'));
  return {
    sha256: crypto.createHash('sha256').update(text).digest('hex'),
    packed: await gzip(text),
    entries: names.length,
    etag: (res.headers.get('etag') || '').slice(0, 200) || null
  };
}

/** One list, if it is its turn. The next one is set first, so that a crash or a refusal does not ask in a circle. */
async function refresh(id) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `UPDATE name_lists SET next_at = NOW() + CASE WHEN sha256 IS NULL THEN INTERVAL '10 minutes' ELSE INTERVAL '1 hour' END
      WHERE id = $1 AND next_at <= NOW()
     RETURNING etag, entries, sha256`,
    [id]
  );
  if (rows.length === 0) return false;
  const before = rows[0];
  const now = await get(id, before.sha256 ? before.etag : null);
  // A list that lost most of its names is more likely broken than clean.
  if (now && now.entries < before.entries / 2) throw new Error(`it has ${now.entries} names and had ${before.entries}`);
  await pool.query(
    `UPDATE name_lists SET fetched_at = NOW(), failing_since = NULL, next_at = NOW() + INTERVAL '1 day',
            sha256 = COALESCE($2, sha256), packed = COALESCE($3, packed), entries = COALESCE($4, entries),
            etag = CASE WHEN $2::text IS NULL THEN etag ELSE $5 END
      WHERE id = $1`,
    [id, now?.sha256, now?.packed, now?.entries, now?.etag]
  );
  return Boolean(now) && now.sha256 !== before.sha256;
}

/** Fetches what is due and drops what nobody uses. */
async function sweep() {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT DISTINCT unnest(o.name_lists) AS id FROM name_filters f JOIN nodes n ON n.id = f.node_id
       JOIN organizations o ON o.id = COALESCE(n.organization_id, 'org-default') WHERE f.mode = 'lists'`
  );
  const used = rows.map((r) => r.id).filter((id) => LISTS[id]);
  await pool.query(
    `DELETE FROM name_lists WHERE NOT id = ANY($1) AND NOT (id = ANY($2) AND EXISTS (
       SELECT 1 FROM unnest($1::text[]) u(id) LEFT JOIN name_lists l USING (id) WHERE u.id = ANY($2) AND l.sha256 IS NULL))`,
    [used, EITHER]
  );
  await pool.query('INSERT INTO name_lists (id) SELECT unnest($1::text[]) ON CONFLICT (id) DO NOTHING', [used]);
  let changed = false;
  for (const id of used) {
    try {
      changed = (await refresh(id)) || changed;
    } catch (err) {
      logger.warn(`[NAMES] the list ${id} was not fetched: ${err.message}`);
      await pool.query('UPDATE name_lists SET failing_since = COALESCE(failing_since, NOW()) WHERE id = $1', [id]);
    }
  }
  if (changed) await require('./AclEngine').bumpNetmap();
}

/** A list by the hash of its text, compressed, or null. */
async function packed(sha256) {
  const { rows } = await getPgPool().query('SELECT packed FROM name_lists WHERE sha256 = $1', [sha256]);
  return rows[0]?.packed ?? null;
}

/** How each list is, for the page of an administrator. */
async function overview() {
  const { rows } = await getPgPool().query('SELECT id, entries, fetched_at, failing_since FROM name_lists');
  return Object.keys(LISTS).map((id) => {
    const row = rows.find((r) => r.id === id);
    return {
      id,
      entries: row?.entries || 0,
      fetched_at: row?.fetched_at ?? null,
      failing: Boolean(row?.failing_since)
    };
  });
}

module.exports = { LISTS, EITHER, isName, namesIn, sweep, packed, overview };
