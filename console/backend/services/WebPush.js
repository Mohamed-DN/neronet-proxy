/**
 * Web Push: a message to a browser that is closed, through the push service of whoever makes the browser
 * (RFC 8030), encrypted to that browser (RFC 8291) and signed by this server (RFC 8292).
 *
 * The push service sees that this server sent something of a fixed size to one of its browsers, and when. It does not
 * see what.
 */
const crypto = require('crypto');

const CURVE = 'prime256v1';
/** Every message has this size before encryption, so that its size says nothing. */
const PADDED = 256;
const RECORD_SIZE = 4096;
const TOKEN_SECONDS = 12 * 3600;
const TIMEOUT_MS = 10_000;
/** What says that this server does not answer, and that it is back: a phone that was off gets the last one only. */
const SERVER_TOPIC = 'server';
/**
 * Whoever answers for the server, which RFC 8292 asks for and Apple insists on. The project and not the server's own
 * address or its owner's e-mail: the push services would keep those.
 */
const CONTACT = 'https://github.com/Mohamed-DN/neronet-proxy';

/**
 * The push services of Chrome and Edge on Android, Firefox, Safari, and Edge on Windows. The address comes from the
 * browser, so without a list a signed-in person could make this server send requests to any machine it can reach.
 */
const HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];

const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const hkdf = (key, salt, info, length) => Buffer.from(crypto.hkdfSync('sha256', key, salt, info, length));

/** The subscription a browser gave, checked, or null. */
function parseSubscription(value) {
  const { endpoint, keys } = value && typeof value === 'object' ? value : {};
  if (typeof endpoint !== 'string' || endpoint.length > 1024 || !keys || typeof keys !== 'object') return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const known = HOSTS.some((host) => (host.startsWith('.') ? url.hostname.endsWith(host) : url.hostname === host));
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !known) return null;
  if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') return null;
  const publicKey = Buffer.from(keys.p256dh, 'base64url');
  if (publicKey.length !== 65 || Buffer.from(keys.auth, 'base64url').length !== 16) return null;
  try {
    // Refuses a point that is not on the curve.
    crypto.ECDH.convertKey(publicKey, CURVE);
  } catch {
    return null;
  }
  return { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** A new identity for a server: { publicKey, privateKey }, both base64url. */
function newIdentity() {
  const ecdh = crypto.createECDH(CURVE);
  ecdh.generateKeys();
  // Node leaves out leading zero bytes, which about one key in 256 has; a JWK holds all 32 (RFC 7518, section 6.2.2.1).
  const secret = Buffer.alloc(32);
  const short = ecdh.getPrivateKey();
  short.copy(secret, secret.length - short.length);
  return { publicKey: b64(ecdh.getPublicKey()), privateKey: b64(secret) };
}

/** Encrypts to one browser. `once` holds the key and salt of this message; given only by the test of RFC 8291. */
function encrypt(plaintext, { p256dh, auth }, padTo = 0, once = {}) {
  const theirs = Buffer.from(p256dh, 'base64url');
  const ours = crypto.createECDH(CURVE);
  if (once.privateKey) ours.setPrivateKey(once.privateKey);
  else ours.generateKeys();
  const salt = once.salt || crypto.randomBytes(16);
  const publicKey = ours.getPublicKey();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), theirs, publicKey]);
  const shared = hkdf(ours.computeSecret(theirs), Buffer.from(auth, 'base64url'), info, 32);
  const cipher = crypto.createCipheriv(
    'aes-128-gcm',
    hkdf(shared, salt, 'Content-Encoding: aes128gcm\0', 16),
    hkdf(shared, salt, 'Content-Encoding: nonce\0', 12)
  );
  const message = Buffer.from(plaintext);
  const padding = Buffer.alloc(1 + Math.max(0, padTo - message.length));
  padding[0] = 2; // the last record
  const header = Buffer.alloc(5);
  header.writeUInt32BE(RECORD_SIZE);
  header[4] = publicKey.length;
  return Buffer.concat([
    salt,
    header,
    publicKey,
    cipher.update(message),
    cipher.update(padding),
    cipher.final(),
    cipher.getAuthTag()
  ]);
}

/** The proof, for one push service, that this server is the one the browser subscribed to. */
const authorization = (endpoint, identity, now) =>
  `vapid t=${tokenFor(endpoint, identity, now)}, k=${identity.publicKey}`;

/** It covers the push service and the time, not the message: whoever has it can send others that say nothing. */
function tokenFor(endpoint, { publicKey, privateKey }, now = Date.now(), seconds = TOKEN_SECONDS) {
  const point = Buffer.from(publicKey, 'base64url');
  const key = crypto.createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) }
  });
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + seconds, sub: CONTACT };
  const signed = [{ typ: 'JWT', alg: 'ES256' }, claims].map((part) => b64(JSON.stringify(part))).join('.');
  const signature = crypto.sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' });
  return `${signed}.${b64(signature)}`;
}

/** One message made ready for a device that may send it later and holds no key (ADR 0085). */
function seal({ endpoint, keys }, message, identity, { ttl, topic, tokenSeconds }) {
  return {
    address: endpoint,
    token: tokenFor(endpoint, identity, Date.now(), tokenSeconds),
    key: identity.publicKey,
    body: b64(encrypt(JSON.stringify(message), keys, PADDED)),
    topic,
    ttl
  };
}

/**
 * Hands one message to the push service. Returns 'sent', 'gone' when the browser no longer wants any, or 'failed'.
 * `ttl` is for how many seconds the service keeps it while the browser cannot be reached.
 */
async function send(subscription, message, identity, { ttl = 86_400, topic, fetch = globalThis.fetch } = {}) {
  try {
    const res = await fetch(subscription.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        Authorization: authorization(subscription.endpoint, identity),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: 'high',
        ...(topic && { Topic: topic })
      },
      body: encrypt(JSON.stringify(message), subscription.keys, PADDED)
    });
    await res.body?.cancel();
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

module.exports = { SERVER_TOPIC, seal, parseSubscription, newIdentity, encrypt, authorization, send };
