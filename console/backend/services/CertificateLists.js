/**
 * The public lists of certificates (ADR 0070). Every certificate a browser accepts is written there, so one for the names of
 * this network that this server did not order can be seen. The lists are read through Cert Spotter, which learns the ending
 * of the names; it is public there since our own first certificate, and before that nobody is asked.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const { readAnswer } = require('../utils/readAnswer');

const TIMEOUT_MS = 30_000;
const MAX_ANSWER = 8 * 1024 * 1024;
/** A look goes on after this many answers later, and does not keep the others waiting. */
const PAGES_AT_ONCE = 10;
/** So many are kept: with more, the first ones say enough. */
const MOST = 20;

const api = () => process.env.SOVEREIGN_CERTIFICATE_LISTS || 'https://api.certspotter.com/v1/issuances';

/** A public key (SPKI, base64) as the lists name it. */
const nameOfKey = (key) => crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex');

async function ask(ending, after) {
  const url = new URL(api());
  url.search = new URLSearchParams([
    ['domain', ending],
    ['include_subdomains', 'true'],
    ['expand', 'dns_names'],
    ['expand', 'issuer'],
    ...(after ? [['after', after]] : [])
  ]).toString();
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const said = await readAnswer(res, MAX_ANSWER);
  if (!res.ok) throw new Error(`the lists answered ${res.status}`);
  const found = JSON.parse(said);
  if (!Array.isArray(found)) throw new Error('the lists answered something else');
  return found;
}

/** Whether a browser would take it for a page of the network: for all names, or for one directly below the ending. */
const standsFor = (name, ending) =>
  typeof name === 'string' &&
  name.toLowerCase().endsWith(`.${ending}`) &&
  !name.slice(0, -ending.length - 1).includes('.');

/** What is kept of one entry, or null for one that is no danger to a page. */
function read(entry, ending) {
  if (entry?.server_auth === false || entry?.revoked === true || !/^[0-9a-f]{64}$/.test(entry?.pubkey_sha256))
    return null;
  const until = new Date(entry.not_after);
  if (!(until > new Date())) return null;
  const names = (Array.isArray(entry.dns_names) ? entry.dns_names : []).filter((name) => standsFor(name, ending));
  if (names.length === 0) return null;
  const from = new Date(entry.not_before);
  return {
    key: entry.pubkey_sha256,
    names: names.slice(0, 5).map((name) => name.toLowerCase().slice(0, 253)),
    issuer: String(entry.issuer?.friendly_name || entry.issuer?.name || '').slice(0, 200),
    from: Number.isNaN(from.getTime()) ? null : from.toISOString(),
    until: until.toISOString()
  };
}

const isOver = (one) => !(new Date(one.until) > new Date());

/** One network's look, if it is its turn. The next one is set first, so that a crash or a refusal does not ask in a circle. */
async function look(organizationId, ending) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `UPDATE door_certificates SET lists_next_at = NOW() + INTERVAL '6 hours',
            lists_after = CASE WHEN lists_ending = $2 THEN lists_after END,
            strange_certificates = CASE WHEN lists_ending = $2 THEN strange_certificates ELSE '[]' END, lists_ending = $2
      WHERE organization_id = $1 AND watch_lists
        -- Further away than any pause: set by a clock that was ahead.
        AND (lists_next_at <= NOW() OR lists_next_at > NOW() + INTERVAL '8 days')
      RETURNING lists_after, strange_certificates`,
    [organizationId, ending]
  );
  if (rows.length === 0) return;
  let after = rows[0].lists_after;
  let atEnd = false;
  const found = [];
  for (let i = 0; i < PAGES_AT_ONCE && !atEnd; i++) {
    const entries = await ask(ending, after);
    atEnd = entries.length === 0;
    found.push(...entries.map((entry) => read(entry, ending)).filter(Boolean));
    if (!atEnd) {
      const last = entries.at(-1).id;
      if (typeof last !== 'string' || last.length > 100 || last === after) throw new Error('the lists do not go on');
      after = last;
    }
  }
  // One key is one finding, however often a certificate was made for it. Ours were ordered, and are known before they are listed.
  await pool.query(
    `UPDATE door_certificates SET lists_after = $3, lists_seen_at = CASE WHEN $5 THEN NOW() ELSE lists_seen_at END,
            lists_failing_since = NULL,
            lists_next_at = NOW() + CASE WHEN $5 THEN INTERVAL '1 day' ELSE INTERVAL '10 minutes' END,
            strange_certificates = (SELECT COALESCE(jsonb_agg(one), '[]') FROM (
              SELECT DISTINCT ON (one->>'key') one FROM jsonb_array_elements(strange_certificates || $4::jsonb) one
               WHERE (one->>'until')::timestamptz > NOW() AND NOT one->>'key' = ANY(known_keys)
               ORDER BY one->>'key', one->>'until' DESC LIMIT ${MOST}) kept)
      WHERE organization_id = $1 AND watch_lists AND lists_ending = $2`,
    [organizationId, ending, after, JSON.stringify(found), atEnd]
  );
}

/** Whether the looks fail. AlertService rings when this lasts for days. */
const failed = (organizationId, is = true) =>
  getPgPool().query(
    'UPDATE door_certificates SET lists_failing_since = CASE WHEN $2 THEN COALESCE(lists_failing_since, NOW()) END WHERE organization_id = $1',
    [organizationId, is]
  );

/** For the page of an administrator. */
const overview = (row, ending) => ({
  on: row.watch_lists,
  seen_at: row.lists_ending === ending ? row.lists_seen_at : null,
  failing: row.lists_failing_since !== null,
  // With so many kept there may be more, which are read once these are known.
  more: row.lists_ending === ending && row.strange_certificates.length >= MOST,
  strange: row.lists_ending === ending ? row.strange_certificates.filter((one) => !isOver(one)) : []
});

/** Turns it on or off. What was found stays, and so does the time of the next look: to and fro is no way to ask more often. */
async function watch(organizationId, on) {
  const { rowCount } = await getPgPool().query(
    'UPDATE door_certificates SET watch_lists = $2, lists_failing_since = NULL WHERE organization_id = $1 AND watch_lists <> $2',
    [organizationId, on]
  );
  return rowCount > 0;
}

/** An administrator knows these. Only keys that were found are taken; the answer is which. */
async function know(organizationId, keys) {
  const { rows } = await getPgPool().query(
    `WITH was AS (SELECT organization_id, strange_certificates AS all_of_them FROM door_certificates WHERE organization_id = $1 FOR UPDATE)
     UPDATE door_certificates c SET
            known_keys = c.known_keys || ARRAY(SELECT one->>'key' FROM jsonb_array_elements(was.all_of_them) one WHERE one->>'key' = ANY($2)),
            -- There may be more than were kept: they are read again from the beginning.
            lists_after = CASE WHEN jsonb_array_length(was.all_of_them) < ${MOST} THEN c.lists_after END,
            strange_certificates = (SELECT COALESCE(jsonb_agg(one), '[]') FROM jsonb_array_elements(was.all_of_them) one
                                     WHERE NOT one->>'key' = ANY($2))
       FROM was WHERE c.organization_id = was.organization_id
     RETURNING (SELECT COALESCE(jsonb_agg(one), '[]') FROM jsonb_array_elements(was.all_of_them) one
                 WHERE one->>'key' = ANY($2)) AS known`,
    [organizationId, keys]
  );
  return rows[0]?.known || [];
}

module.exports = { nameOfKey, look, failed, overview, watch, know };
