/**
 * Who sent a request to /api/manage (ADR 0108): a signature after RFC 9421, in the one form our own program writes.
 *
 * Everything that could be read in two ways is refused before anything is looked up: another order, another algorithm, a
 * header that is there twice, an address with something encoded in it, an object with one key twice. What the signature
 * covers is what the server then reads: the method, the path and the query as they arrived, this server and the body.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');

const COVERED = '("@method" "@path" "@query" "neronet-server" "content-digest")';
const INPUT = new RegExp(
  `^neronet=(${COVERED.replace(/[()]/g, '\\$&')};created=(\\d{10});expires=(\\d{10});nonce="([A-Za-z0-9_-]{22,43})"` +
    ';keyid="([0-9a-f]{64})";alg="ecdsa-p256-sha256";tag="neronet-manage-v1")$'
);
const SIGNATURE = /^neronet=:([A-Za-z0-9+/]{86}==):$/;
const PATH = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$/;
const QUERY = /^(?:[A-Za-z0-9_.-]+=[A-Za-z0-9_.-]*(?:&|$))*$/;
/** A signature is good for a minute at most, and the clock of a PC may be this far from ours. */
const MOST_SECONDS = 60;
const CLOCK_SECONDS = 60;
/** Those that decide, each at most once. */
const SINGLE = ['signature', 'signature-input', 'content-digest', 'neronet-server', 'content-type', 'host'];
/** What only a browser or a person's session sends. */
const FOREIGN = /^(?:origin|cookie|authorization|sec-fetch-.*)$/;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const refused = () => refuse(401, 'key_refused', 'this key does not work');

/** A public key as a program sends it: a point of P-256, not compressed. Null for anything that is none. */
function keyOf(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]{87}=$/.test(text)) return null;
  const point = Buffer.from(text, 'base64');
  if (point.length !== 65 || point[0] !== 4 || point.toString('base64') !== text) return null;
  const [x, y] = [point.subarray(1, 33), point.subarray(33)].map((half) => half.toString('base64url'));
  try {
    return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
  } catch {
    return null;
  }
}

const fingerprintOf = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'base64')).digest('hex');

const CONSONANTS = 'bdfghjklmnprstvz';
const VOWELS = 'aiou';
/** Four words that can be read out and compared, for the first 64 bits of the fingerprint (proquints). */
function wordsOf(fingerprint) {
  return fingerprint
    .slice(0, 16)
    .match(/.{4}/g)
    .map((part) => {
      const n = parseInt(part, 16);
      return [
        CONSONANTS[n >> 12],
        VOWELS[(n >> 10) & 3],
        CONSONANTS[(n >> 6) & 15],
        VOWELS[(n >> 4) & 3],
        CONSONANTS[n & 15]
      ].join('');
    });
}

/** What a request claims, in the one form that is taken. */
function claimOf(req) {
  const names = req.rawHeaders.filter((_, i) => i % 2 === 0).map((name) => name.toLowerCase());
  const twice = SINGLE.some((name) => names.filter((n) => n === name).length > 1);
  if (twice || names.some((name) => FOREIGN.test(name))) throw refused();
  const [, parameters, created, expires, nonce, fingerprint] = INPUT.exec(req.headers['signature-input'] ?? '') ?? [];
  const [, signature] = SIGNATURE.exec(req.headers.signature ?? '') ?? [];
  const at = req.originalUrl.indexOf('?');
  const path = at < 0 ? req.originalUrl : req.originalUrl.slice(0, at);
  const query = at < 0 ? '' : req.originalUrl.slice(at + 1);
  if (!parameters || !signature || !PATH.test(path) || !QUERY.test(query)) throw refused();
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const digest = `sha-256=:${crypto.createHash('sha256').update(body).digest('base64')}:`;
  if (req.headers['content-digest'] !== digest) throw refused();
  return {
    fingerprint,
    nonce,
    created: Number(created),
    expires: Number(expires),
    server: req.headers['neronet-server'],
    signature: Buffer.from(signature, 'base64'),
    base: [
      `"@method": ${req.method}`,
      `"@path": ${path}`,
      `"@query": ?${query}`,
      `"neronet-server": ${req.headers['neronet-server']}`,
      `"content-digest": ${digest}`,
      `"@signature-params": ${parameters}`
    ].join('\n')
  };
}

/** What this server is called in a signature. Made once, when it is asked for the first time. */
async function serverId() {
  const pool = getPgPool();
  const read = async () => (await pool.query('SELECT id FROM manage_server')).rows[0]?.id;
  const known = await read();
  if (known) return known;
  await pool.query('INSERT INTO manage_server (id) VALUES ($1) ON CONFLICT DO NOTHING', [`nns-${crypto.randomUUID()}`]);
  return read();
}

/**
 * Whether the claim holds for this public key, once. Until the signature holds there is one answer; after that whoever
 * asks has the key, and may hear that their clock is wrong.
 */
async function check(claim, publicKey) {
  const key = publicKey && fingerprintOf(publicKey) === claim.fingerprint ? keyOf(publicKey) : null;
  const holds =
    key &&
    claim.server === (await serverId()) &&
    crypto.verify('sha256', Buffer.from(claim.base), { key, dsaEncoding: 'ieee-p1363' }, claim.signature);
  if (!holds) throw refused();
  const now = Date.now() / 1000;
  const { created, expires } = claim;
  if (created > now + CLOCK_SECONDS || expires < now - CLOCK_SECONDS) {
    throw refuse(401, 'clock_differs', 'the clock of this computer and that of the server differ too much');
  }
  if (expires <= created || expires - created > MOST_SECONDS) throw refused();
  const pool = getPgPool();
  await pool.query('DELETE FROM manage_nonces WHERE until < NOW()');
  // By the clock that made it stale above, and longer: for as long as it would be taken, it is known.
  const { rowCount } = await pool.query(
    `INSERT INTO manage_nonces (fingerprint, nonce, until) VALUES ($1, $2, NOW() + INTERVAL '10 minutes') ON CONFLICT DO NOTHING`,
    [claim.fingerprint, claim.nonce]
  );
  if (rowCount === 0) throw refused();
}

/** The object in a body. One with the same key twice is none: another reader could take the other one. */
function objectOf(body) {
  const bad = () => refuse(400, 'invalid_request', 'the body must be one JSON object, with no key twice');
  let text;
  let value;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    value = JSON.parse(text);
  } catch {
    throw bad();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const keysIn = (v) =>
    v && typeof v === 'object'
      ? Object.values(v).reduce((n, one) => n + keysIn(one), Array.isArray(v) ? 0 : Object.keys(v).length)
      : 0;
  // In valid JSON a string before a colon is a key, and nothing else is.
  const written = [...text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(([, colon]) => colon).length;
  if (written !== keysIn(value)) throw bad();
  return value;
}

module.exports = { claimOf, check, fingerprintOf, keyOf, objectOf, serverId, wordsOf };
