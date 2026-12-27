/**
 * OpenID Connect as this server speaks it: discovery, keys, ID tokens, the token endpoint, and the sealed cookie that ties
 * a sign-in to the browser that started it. Knows nothing of accounts.
 *
 * A strict provider (the shared sign-in, ADR 0069) is trusted by the signing keys an administrator stored, signs with
 * ES256, and has all its endpoints at its own origin. Of any other provider the published keys are fetched.
 */

'use strict';

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');

const STATE_TTL_MS = 10 * 60 * 1000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 5000;
const MAX_ANSWER_BYTES = 256 * 1024;
const CLOCK_TOLERANCE_S = 60;
const STRICT_ALGORITHMS = ['ES256'];
const ID_TOKEN_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512'];
const SCOPE = 'openid profile email groups offline_access';

// issuer -> { doc, jwks, fetchedAt }
const providerCache = new Map();

/** A refusal whose message may be shown to whoever is signing in. The code is for the console, which has its own words. */
class OidcError extends Error {
  constructor(message, code = null) {
    super(message);
    if (code) this.code = code;
  }
}

const randomToken = () => crypto.randomBytes(32).toString('base64url');

function pendingKey() {
  return Buffer.from(crypto.hkdfSync('sha256', env.JWT_SECRET, Buffer.alloc(0), 'neronet/oidc-pending/v1', 32));
}

function sealPending(pending) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', pendingKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(pending), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

/** What this browser started, for this purpose and with this state. Throws for anything this server did not seal. */
function openPending(sealed, state, purpose) {
  let pending = null;
  try {
    const raw = Buffer.from(String(sealed), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', pendingKey(), raw.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(raw.subarray(12, 28));
    pending = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch {
    pending = null;
  }
  if (!pending || pending.state !== state || pending.purpose !== purpose) {
    throw new OidcError('Invalid or expired OIDC state parameter', 'attempt_unknown');
  }
  if (pending.expiresAt < Date.now()) {
    throw new OidcError('OIDC authorization request timed out', 'attempt_expired');
  }
  return pending;
}

/**
 * Plain HTTP is accepted for loopback only, which is what a provider on the same host
 * during development or in tests looks like. Everything else must be HTTPS.
 */
function assertProviderUrl(value, what) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new OidcError(`OIDC ${what} is not a valid URL`, 'bad_address');
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new OidcError(`OIDC ${what} must use https`, 'bad_address');
  }
  return url;
}

async function boundedJson(res) {
  const parts = [];
  let size = 0;
  for await (const part of res.body || []) {
    size += part.length;
    if (size > MAX_ANSWER_BYTES) throw new OidcError('The identity provider sent too long an answer');
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch {
    return null;
  }
}

async function httpJson(url, options = {}) {
  // A redirect would carry the client's credentials to an address nobody checked.
  const res = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  return { status: res.status, ok: res.ok, body: await boundedJson(res) };
}

/** Provider metadata, cached per issuer. */
async function getProvider(issuer, { strict = false, fresh = false } = {}) {
  let entry = providerCache.get(issuer);
  if (!entry || fresh || Date.now() - entry.fetchedAt >= DISCOVERY_TTL_MS) {
    assertProviderUrl(issuer, 'issuer');
    const discovery = await httpJson(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
    if (!discovery.ok || !discovery.body) {
      throw new OidcError(`OIDC discovery failed (${discovery.status})`);
    }
    // OpenID Connect Discovery 1.0, section 4.3: the issuer must match exactly.
    if (discovery.body.issuer !== issuer) {
      throw new OidcError('OIDC discovery returned a different issuer', 'bad_address');
    }
    entry = { doc: discovery.body, jwks: null, fetchedAt: Date.now() };
  }
  const { doc } = entry;
  for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'revocation_endpoint']) {
    if (!doc[field] && field === 'revocation_endpoint') continue;
    if (!doc[field]) throw new OidcError(`OIDC discovery document lacks ${field}`);
    const url = assertProviderUrl(doc[field], field);
    if (strict && url.origin !== new URL(issuer).origin) {
      throw new OidcError(`OIDC ${field} is at another address than the issuer`, 'bad_address');
    }
  }
  providerCache.set(issuer, entry);
  return entry;
}

/** The keys the provider publishes now, or those it published when last asked. */
async function publishedKeys(provider, { fresh = false } = {}) {
  if (!provider.jwks || fresh) {
    const keys = await httpJson(provider.doc.jwks_uri);
    if (!keys.ok || !keys.body || !Array.isArray(keys.body.keys)) {
      throw new OidcError(`OIDC key set could not be fetched (${keys.status})`);
    }
    provider.jwks = keys.body.keys;
  }
  return provider.jwks;
}

/** RFC 7638: what a key is, whatever name it goes by. Only for the keys a strict provider signs with. */
function thumbprint({ crv, kty, x, y }) {
  return crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest('base64url');
}

/** The keys a strict provider publishes now, as they are stored once an administrator has accepted them. */
async function keysToAccept(issuer) {
  const provider = await getProvider(issuer, { strict: true, fresh: true });
  const keys = (await publishedKeys(provider, { fresh: true }))
    .filter((k) => k.kty === 'EC' && k.crv === 'P-256' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'ES256'))
    .filter((k) => [k.kid, k.x, k.y].every((part) => typeof part === 'string' && part))
    .map(({ kid, kty, crv, x, y }) => ({ kid, kty, crv, x, y }));
  if (keys.length === 0) throw new OidcError('The provider publishes no ES256 key', 'no_usable_key');
  return { provider, keys: keys.map((k) => ({ ...k, thumbprint: thumbprint(k) })) };
}

function findSigningKey(keys, kid) {
  const candidates = keys.filter((k) => !k.use || k.use === 'sig');
  if (kid) return candidates.find((k) => k.kid === kid) || null;
  return candidates.length === 1 ? candidates[0] : null;
}

const newKey = () => new OidcError('The shared sign-in has a new key', 'new_key');

/** The key a token has to be signed with, by the name the token gives. */
async function signingKeyFor(config, header) {
  if (config.strict) {
    const stored = header.kid ? findSigningKey(config.signing_keys, header.kid) : null;
    if (!stored) throw newKey();
    return stored;
  }
  const provider = await getProvider(config.issuer_url);
  const key =
    findSigningKey(await publishedKeys(provider), header.kid) ||
    // The provider may have rotated its keys since they were cached.
    findSigningKey(await publishedKeys(provider, { fresh: true }), header.kid);
  if (!key) throw new OidcError('ID token is signed with an unknown key');
  return key;
}

/** Verify an ID token and return its claims. Throws on any failure. Without a nonce, one in the token is not looked at. */
async function verifyIdToken(idToken, config, { nonce } = {}) {
  const decoded = jwt.decode(idToken, { complete: true });
  const accepted = config.strict ? STRICT_ALGORITHMS : ID_TOKEN_ALGORITHMS;
  if (!decoded || !decoded.header || !accepted.includes(decoded.header.alg)) {
    throw new OidcError('ID token is malformed or uses an unaccepted algorithm');
  }
  const jwk = await signingKeyFor(config, decoded.header);

  let claims;
  try {
    const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    claims = jwt.verify(idToken, key, {
      algorithms: [decoded.header.alg],
      issuer: config.issuer_url,
      audience: config.client_id,
      clockTolerance: CLOCK_TOLERANCE_S
    });
  } catch (err) {
    // The token came from the provider itself: another key goes by the name of the stored one.
    if (config.strict && err.message === 'invalid signature') throw newKey();
    throw new OidcError(`ID token rejected: ${err.message}`);
  }

  // The library checks these only where they are.
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
    throw new OidcError('ID token rejected: no time');
  }
  if (claims.iat > Date.now() / 1000 + CLOCK_TOLERANCE_S) {
    throw new OidcError('ID token rejected: issued in the future');
  }
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.client_id) {
    throw new OidcError('ID token rejected: authorized party mismatch');
  }
  if (nonce !== undefined && claims.nonce !== nonce) {
    throw new OidcError('ID token rejected: nonce mismatch');
  }
  if (!claims.sub || typeof claims.sub !== 'string') {
    throw new OidcError('ID token rejected: no subject');
  }
  return claims;
}

const basicOf = ({ client_id: id, client_secret: secret }) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`;

/** Asks NeroID which of these people are still in which of these groups (ADR 0089). No other provider knows the question. */
function askStill(config, question) {
  const url = assertProviderUrl(`${config.issuer_url.replace(/\/+$/, '')}/still`, 'question');
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: basicOf(config) };
  return httpJson(url, { method: 'POST', headers, body: JSON.stringify(question) });
}

/**
 * POST to one of the provider's endpoints with the client's credentials.
 * client_secret_basic unless the provider only advertises client_secret_post.
 */
async function clientRequest(provider, endpoint, config, params) {
  const body = new URLSearchParams(params);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };

  const methods = provider.doc.token_endpoint_auth_methods_supported;
  if (Array.isArray(methods) && !methods.includes('client_secret_basic') && methods.includes('client_secret_post')) {
    body.set('client_id', config.client_id);
    body.set('client_secret', config.client_secret);
  } else {
    headers.Authorization = basicOf(config);
  }

  return httpJson(endpoint, { method: 'POST', headers, body: body.toString() });
}

const refusedClient = (answer) => answer.status === 401 || answer.body?.error === 'invalid_client';

/**
 * Where to send the browser, and what it has to bring back. `pending` goes into an HttpOnly cookie: sealed, so the browser
 * can neither read nor change what is in it.
 */
async function begin(config, { redirectUri, purpose, prompt, ...rest }) {
  const provider = await getProvider(config.issuer_url, { strict: config.strict });
  const state = randomToken();
  const nonce = randomToken();
  const codeVerifier = randomToken();
  const pending = sealPending({
    ...rest,
    purpose,
    state,
    nonce,
    codeVerifier,
    redirectUri,
    configId: config.id,
    organizationId: config.organization_id,
    startedAt: Date.now(),
    expiresAt: Date.now() + STATE_TTL_MS
  });

  const authUrl = new URL(provider.doc.authorization_endpoint);
  const asked = {
    client_id: config.client_id,
    response_type: 'code',
    scope: SCOPE,
    redirect_uri: redirectUri,
    state,
    nonce,
    code_challenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...(prompt ? { prompt } : {})
  };
  for (const [name, value] of Object.entries(asked)) authUrl.searchParams.set(name, value);
  return { authUrl: authUrl.toString(), state, pending };
}

/** Redeems the code this browser brought back. Answers with the checked claims and the refresh token. */
async function redeemCode(config, code, pending) {
  const provider = await getProvider(config.issuer_url, { strict: config.strict });
  const answer = await clientRequest(provider, provider.doc.token_endpoint, config, {
    grant_type: 'authorization_code',
    code: String(code),
    redirect_uri: pending.redirectUri,
    code_verifier: pending.codeVerifier
  });
  if (!answer.ok || !answer.body || !answer.body.id_token) {
    if (refusedClient(answer)) {
      throw new OidcError('The identity provider does not accept this server', 'client_refused');
    }
    const reason = answer.body && answer.body.error ? answer.body.error : `status ${answer.status}`;
    throw new OidcError(`Identity provider refused the authorization code (${reason})`);
  }
  const claims = await verifyIdToken(answer.body.id_token, config, { nonce: pending.nonce });
  const refreshToken = typeof answer.body.refresh_token === 'string' ? answer.body.refresh_token : null;
  if (config.strict && !refreshToken) {
    throw new OidcError('The identity provider gave no way to ask again later');
  }
  return { claims, refreshToken };
}

/** Tells the provider that a refresh token is not needed any more. Nothing depends on the answer. */
async function revokeAtProvider(config, refreshToken) {
  const provider = await getProvider(config.issuer_url, { strict: config.strict });
  if (!provider.doc.revocation_endpoint) return;
  await clientRequest(provider, provider.doc.revocation_endpoint, config, {
    token: refreshToken,
    token_type_hint: 'refresh_token'
  });
}

module.exports = {
  OidcError,
  STATE_TTL_MS,
  CLOCK_TOLERANCE_S,
  assertProviderUrl,
  openPending,
  getProvider,
  keysToAccept,
  verifyIdToken,
  clientRequest,
  askStill,
  refusedClient,
  begin,
  redeemCode,
  revokeAtProvider,
  /** Forget cached provider metadata. For tests. */
  resetCaches: () => providerCache.clear()
};
