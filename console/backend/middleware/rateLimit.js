const crypto = require('crypto');
const jwt = require('jsonwebtoken');
/**
 * Request rate limiting, backed by Valkey with an in-process fallback.
 *
 * The API had no rate limiting of any kind. /api/auth/login accepted unlimited
 * attempts, and bcrypt makes that worse rather than better: each attempt burns
 * ~100ms of CPU on a single-threaded process, so brute force doubles as a cheap
 * denial of service. /v4/control/register hands out overlay addresses from a finite
 * pool, so an unlimited caller can exhaust the mesh's address space.
 *
 * Counters live in Valkey so that every control-plane instance shares one budget.
 * Without that, N instances behind a load balancer multiply every limit by N.
 */

const { getValkeyClient, NAMESPACE } = require('../db/valkey');
const config = require('../config/env');
const logger = require('../utils/logger');

/**
 * Whether limiting is switched off for this process.
 *
 * Test suites deliberately hammer the auth endpoints -- injection fuzzing and
 * constant-time verification both need hundreds of attempts -- and a limiter that
 * stops them is a limiter doing its job, not a test failure.
 *
 * The flag is read once and is ignored outright under NODE_ENV=production. An
 * escape hatch that a misplaced environment variable can turn into an open door is
 * not an escape hatch, it is the vulnerability with a friendlier name.
 */
const LIMITING_DISABLED = process.env.SOVEREIGN_RATE_LIMIT_DISABLED === 'true' && !config.IS_PRODUCTION;

if (LIMITING_DISABLED) {
  logger.warn('Rate limiting is DISABLED for this process. Never set SOVEREIGN_RATE_LIMIT_DISABLED outside tests.');
}

/**
 * In-process fallback, used when Valkey is unreachable.
 *
 * It only protects a single instance, which is why it is a fallback and not the
 * design. Entries are swept lazily to keep the map from growing without bound.
 */
const localCounters = new Map();
let lastSweep = Date.now();

function sweepLocalCounters(now) {
  if (now - lastSweep < 60_000) return;
  lastSweep = now;
  for (const [key, entry] of localCounters) {
    if (entry.resetAt <= now) localCounters.delete(key);
  }
}

function hitLocal(key, windowMs, now) {
  sweepLocalCounters(now);

  const entry = localCounters.get(key);
  if (!entry || entry.resetAt <= now) {
    const fresh = { count: 1, resetAt: now + windowMs };
    localCounters.set(key, fresh);
    return fresh;
  }

  entry.count += 1;
  return entry;
}

async function hitValkey(client, key, windowMs, now) {
  // INCR then EXPIRE only on first hit: a fixed window, not a sliding one. The
  // known trade-off is that a caller can spend one window's budget at the end of a
  // window and another at the start of the next. For the limits below that worst
  // case is still far under what an attack needs, and it costs one round trip
  // instead of the sorted-set bookkeeping a sliding window requires.
  const count = await client.incr(key);
  if (count === 1) {
    await client.pexpire(key, windowMs);
  }

  let ttl = await client.pttl(key);
  if (ttl < 0) {
    // Key exists without a TTL (a crash between INCR and EXPIRE). Repair it rather
    // than leaving a counter that never resets and locks the caller out forever.
    await client.pexpire(key, windowMs);
    ttl = windowMs;
  }

  return { count, resetAt: now + ttl };
}

/**
 * Build a rate limiting middleware.
 *
 * `failClosed` decides what happens when Valkey is unreachable AND the in-process
 * fallback is not considered sufficient. For authentication the limiter is the
 * security control itself, so losing it must not silently open the door; for
 * ordinary endpoints an outage of the cache should not take the API down with it.
 */
function rateLimit({ name, limit, windowMs, keyFn, failClosed = false, message }) {
  // failClosed marks limiters whose absence would be a security failure rather than
  // an availability one. Both paths currently meter locally on a cache outage; the
  // flag records which limiters must never be relaxed further if that changes.
  void failClosed;

  return async function rateLimitMiddleware(req, res, next) {
    if (LIMITING_DISABLED) {
      return next();
    }

    const now = Date.now();
    const scope = keyFn(req);

    // A caller with no resolvable identity cannot be metered. Refusing is correct:
    // otherwise every unidentifiable request shares one bucket, and one attacker
    // locks out everybody.
    if (!scope) {
      return res.status(400).json({ error: 'request could not be attributed for rate limiting' });
    }

    const key = `${NAMESPACE ? `${NAMESPACE}:` : ''}ratelimit:${name}:${scope}`;

    // When Valkey is unreachable the limit degrades to per-instance rather than
    // disappearing. That is the whole reason the in-process counter exists: an
    // attacker who can knock over the cache must not thereby remove the control
    // that stops them brute-forcing the login.
    let state;
    const client = getValkeyClient();

    if (client) {
      try {
        state = await hitValkey(client, key, windowMs, now);
      } catch (err) {
        logger.warn(`Rate limiter could not reach Valkey (${err.message}); falling back to in-process counters.`);
        state = hitLocal(key, windowMs, now);
      }
    } else {
      state = hitLocal(key, windowMs, now);
    }

    const remaining = Math.max(0, limit - state.count);
    res.setHeader('RateLimit-Limit', String(limit));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(Math.ceil((state.resetAt - now) / 1000)));

    if (state.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((state.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        error: message || 'too many requests',
        retry_after_seconds: retryAfter
      });
    }

    return next();
  };
}

/** Client address, honouring the proxy chain the app is configured to trust. */
function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || null;
}

// --- Concrete limiters -------------------------------------------------------

// Metered per address AND per attempted username, so one attacker cannot lock a
// specific account out by exhausting its budget from elsewhere, and cannot spread
// an attack across usernames from one address either.
const loginLimiter = rateLimit({
  name: 'login',
  limit: 8,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in attempts; wait before trying again',
  keyFn: (req) => {
    const ip = clientIp(req);
    if (!ip) return null;
    const username = String(req.body?.username || '')
      .toLowerCase()
      .slice(0, 64);
    return `${ip}|${username}`;
  }
});

// Every attempt costs the server a quarter of a second of computing, also for a name nobody has, and changing the name
// starts a new budget above. This one is per address, wide enough for a household or an office behind one.
const loginAddressLimiter = rateLimit({
  name: 'login-address',
  limit: 100,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in attempts; wait before trying again',
  keyFn: clientIp
});

// Starting a sign-in at an identity provider makes this server call that provider.
const oidcStartLimiter = rateLimit({
  name: 'oidc-start',
  limit: 30,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in attempts; wait before trying again',
  keyFn: clientIp
});

// Coming back from there. A household or an office is behind one address and gives no name here, and whoever comes back
// has already been let in there: nothing can be guessed.
const oidcFinishLimiter = rateLimit({
  name: 'oidc-finish',
  limit: 30,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in attempts; wait before trying again',
  keyFn: clientIp
});

// Second-factor steps of everybody behind one address, wide enough for a household or an office.
const mfaAddressLimiter = rateLimit({
  name: 'mfa-address',
  limit: 100,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many second-factor attempts; wait before trying again',
  keyFn: clientIp
});

// And of one account from one address, however many times the password step is done again. The account comes only from a
// challenge that this server signed: a made-up one would start a new count each time. Without one the address counts.
const mfaAccountLimiter = rateLimit({
  name: 'mfa-account',
  limit: 8,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many second-factor attempts; wait before trying again',
  keyFn: (req) => {
    const ip = clientIp(req);
    if (!ip) return null;
    try {
      const { type, sub } = jwt.verify(req.body?.mfa_token, config.JWT_SECRET, { algorithms: ['HS256'] });
      return type === 'mfa_pending' && sub ? `${ip}|${sub}` : ip;
    } catch {
      return ip;
    }
  }
});

// Second-factor completion is metered per password-step challenge (its jti), not
// per claimed username: the username in the body is ignored on this path, so the
// login limiter alone let a password holder spray TOTP codes across fresh buckets.
// A full-session caller has no challenge: authenticatorCodeLimiter.
const mfaChallengeLimiter = rateLimit({
  name: 'mfa-challenge',
  limit: 5,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many second-factor attempts; sign in again',
  keyFn: (req) => {
    const token = typeof req.body?.mfa_token === 'string' ? req.body.mfa_token : null;
    let jti = null;
    try {
      // Only a bucket key: the challenge itself is verified by the route.
      jti = token ? JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8')).jti : null;
    } catch {
      jti = null;
    }
    if (typeof jti === 'string' && /^[0-9a-f-]{36}$/i.test(jti)) return `challenge:${jti.toLowerCase()}`;
    const ip = clientIp(req);
    return ip ? `address:${ip}` : null;
  }
});

// Setting up an authenticator from a session, metered per account. The password step of a sign-in is metered as a
// sign-in. After identifyMfaCaller, which says whose session it is.
const authenticatorSetupLimiter = rateLimit({
  name: 'authenticator-setup',
  limit: 5,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many attempts to set up an authenticator; wait before trying again',
  keyFn: (req) => `user:${req.mfaCaller.user.id}`
});

// The codes that confirm it, from a session.
const authenticatorCodeLimiter = rateLimit({
  name: 'authenticator-code',
  limit: 8,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many second-factor attempts; wait before trying again',
  keyFn: (req) => `user:${req.mfaCaller.user.id}`
});

// Signing in with a passkey. Nothing can be guessed: this is for the work it makes, wide enough for an office.
const passkeyAddressLimiter = rateLimit({
  name: 'passkey-address',
  limit: 200,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in attempts; wait before trying again',
  keyFn: clientIp
});

// Adding one is where a code of the authenticator could be guessed from a session.
const passkeyAddLimiter = rateLimit({
  name: 'passkey-add',
  limit: 8,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many attempts to add a passkey; wait before trying again',
  keyFn: (req) => `user:${req.user.id}`
});

// Account creation is cheap for the caller and expensive for us.
const registerLimiter = rateLimit({
  name: 'register',
  limit: 10,
  windowMs: 60 * 60_000,
  failClosed: true,
  message: 'too many account registrations from this address',
  keyFn: clientIp
});

// Accepting an invitation verifies a secret and creates an account, so it is metered
// like the sign-in: per real client address (one trusted proxy hop, server.js). There is
// no username to add to the key: the secret, not the name, is what is being guessed.
const invitationAcceptLimiter = rateLimit({
  name: 'invitation-accept',
  limit: 10,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many invitation attempts; wait before trying again',
  keyFn: clientIp
});

// Node enrolment allocates an overlay address from a finite pool.
// Enrolment: the caller holds no node credential yet, so the only thing to meter is
// the address. This covers /challenge and /register only. Authenticated node traffic
// has its own limiters below; metering heartbeats by address put every node behind
// one proxy or NAT into a single bucket, and a fleet of a dozen nodes exhausted it.
const enrolmentLimiter = rateLimit({
  name: 'enrolment',
  limit: 60,
  windowMs: 60_000,
  failClosed: true,
  message: 'too many node enrolment attempts',
  keyFn: clientIp
});

// App sign-in (ADR 0040). Starting is public and writes a row, so it is metered by address.
// Polling is every few seconds per app, so it is metered per device code (hashed), not by
// the address a whole office shares. Typing a code is the thing that can be guessed, so
// looking up, approving and denying share one small budget per signed-in person.
const appSigninStartLimiter = rateLimit({
  name: 'app-signin-start',
  limit: 30,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many sign-in requests from this address',
  keyFn: clientIp
});

const appSigninPollLimiter = rateLimit({
  name: 'app-signin-poll',
  limit: 240,
  windowMs: 10 * 60_000,
  failClosed: true,
  message: 'too many sign-in polls',
  keyFn: (req) => {
    const code = typeof req.body?.device_code === 'string' ? req.body.device_code : '';
    if (/^[0-9a-f]{64}$/.test(code))
      return `code:${crypto.createHash('sha256').update(code).digest('hex').slice(0, 32)}`;
    const ip = clientIp(req);
    return ip ? `address:${ip}` : null;
  }
});

const appCodeAttemptLimiter = rateLimit({
  name: 'app-code-attempt',
  limit: 20,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many code attempts; wait before trying again',
  keyFn: (req) => {
    const id = req.user?.id;
    if (typeof id === 'string' && id) return `user:${id}`;
    const ip = clientIp(req);
    return ip ? `address:${ip}` : null;
  }
});

// Approving an app is where a second-factor code is guessed, so it has a budget of its own: five tries
// per person in fifteen minutes, whatever the other code attempts did.
const appApproveLimiter = rateLimit({
  name: 'app-approve',
  limit: 5,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many approval attempts; wait before trying again',
  keyFn: (req) => {
    const id = req.user?.id;
    if (typeof id === 'string' && id) return `user:${id}`;
    const ip = clientIp(req);
    return ip ? `address:${ip}` : null;
  }
});

const appRefreshLimiter = rateLimit({
  name: 'app-refresh',
  limit: 60,
  windowMs: 10 * 60_000,
  failClosed: true,
  message: 'too many token refreshes from this address',
  keyFn: clientIp
});

/**
 * The identity a node presents on authenticated control traffic: a digest of its
 * bearer credential together with the node id it claims. Hashing keeps the credential
 * itself out of the cache keys. A caller with no bearer falls back to its address.
 */
function nodeIdentity(req) {
  const header = String(req.get('authorization') || '');
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const nodeId = String((req.body && req.body.node_id) || '').slice(0, 64);
  if (!bearer) {
    const ip = clientIp(req);
    return ip ? `ip:${ip}` : null;
  }
  const digest = crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 32);
  return `cred:${digest}:${nodeId}`;
}

// One node's control traffic: a heartbeat every 15 s, a netmap fetch when the version
// moves, and the occasional sync. 120 a minute is several times that, and still stops
// a single credential from hammering the control plane.
const nodeTrafficLimiter = rateLimit({
  name: 'node-traffic',
  limit: Number(process.env.SOVEREIGN_NODE_TRAFFIC_PER_MIN || 120),
  windowMs: 60_000,
  failClosed: true,
  message: 'too many control requests from this node',
  keyFn: nodeIdentity
});

// A list of names is megabytes from the database (ADR 0072). A node asks once for each of a few lists a day and keeps it.
const nameListLimiter = rateLimit({
  name: 'name-list',
  limit: 12,
  windowMs: 3_600_000,
  failClosed: true,
  message: 'too many lists of names for this node',
  keyFn: nodeIdentity
});

// A coarse ceiling per address across all node traffic, so a flood of forged
// credentials from one host is still bounded. It is deliberately generous: many real
// nodes can sit behind one NAT, each beating four times a minute.
const nodeAddressCeiling = rateLimit({
  name: 'node-address',
  limit: Number(process.env.SOVEREIGN_NODE_ADDRESS_CEILING_PER_MIN || 6000),
  windowMs: 60_000,
  failClosed: true,
  message: 'too many control requests from this address',
  keyFn: clientIp
});

// A signed-in session guesses the hidden password here, so it is metered per account.
const vaultUnlockLimiter = rateLimit({
  name: 'vault-unlock',
  limit: 8,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many unlock attempts; wait before trying again',
  keyFn: (req) => (req.user?.id ? `user:${req.user.id}` : null)
});

// A trial alert goes out at once. Many together make Telegram ask for a pause, and a real alert would wait for its end.
const alertTrialLimiter = rateLimit({
  name: 'alert-trial',
  limit: 1,
  windowMs: 10_000,
  message: 'one trial in ten seconds; wait a moment',
  keyFn: (req) => (req.user?.id ? `user:${req.user.id}:${String(req.params.id).slice(0, 80)}` : null)
});

// These two are metered per session. Metered per account, whoever holds another session of it could use the tries up,
// and keep its owner from checking in, or from acting, for as long as they like.
const perSession = (req) => {
  if (req.sessionAuthority?.sessionId) return `session:${req.sessionAuthority.sessionId}`;
  return req.user?.id ? `user:${req.user.id}` : null;
};

const ownPasswordLimiter = rateLimit({
  name: 'own-password',
  limit: 5,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many wrong passwords; wait before trying again',
  keyFn: perSession
});

const ownerCheckInLimiter = rateLimit({
  name: 'owner-check-in',
  limit: 5,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many check-in attempts; wait before trying again',
  keyFn: perSession
});

// The custom domain gateway is unauthenticated and verifies a static secret, so the
// only thing standing between a caller and that secret is this limiter. Metered per
// domain and address so one caller cannot grind one domain...
const gatewayAuthAddressLimiter = rateLimit({
  name: 'gateway-auth-address',
  limit: 10,
  windowMs: 15 * 60_000,
  failClosed: true,
  message: 'too many gateway authentication attempts',
  keyFn: (req) => {
    const ip = clientIp(req);
    const domain = gatewayDomain(req);
    if (!ip || !domain) return null;
    return `${domain}|${ip}`;
  }
});

// ...and per domain as well, because an attacker with a list of addresses has an
// unlimited budget against a single domain if the address is part of every key.
const gatewayAuthDomainLimiter = rateLimit({
  name: 'gateway-auth-domain',
  limit: 100,
  windowMs: 60 * 60_000,
  failClosed: true,
  message: 'too many gateway authentication attempts for this domain',
  keyFn: gatewayDomain
});

/** The domain a gateway request is aimed at, normalised as the engine normalises it. */
function gatewayDomain(req) {
  return String(req.params?.domain || '')
    .trim()
    .toLowerCase()
    .slice(0, 253);
}

// Everything else, by address: this stands before the sign-in is read.
const apiLimiter = rateLimit({
  name: 'api',
  limit: 600,
  windowMs: 60_000,
  keyFn: clientIp
});

// The same for a person who has signed in, however many addresses the requests come from (middleware/auth.js).
const personLimiter = rateLimit({
  name: 'api-person',
  limit: 600,
  windowMs: 60_000,
  keyFn: (req) => (req.user?.id ? `user:${req.user.id}` : null)
});

// A program with a key of its own (ADR 0084). By address before the key is looked for, so that wrong keys cost no database,
// wide enough for a home with several programs; and then by key.
const connectAddressLimiter = rateLimit({
  name: 'connect-address',
  limit: 300,
  windowMs: 60_000,
  failClosed: true,
  message: 'too many requests from this address',
  keyFn: clientIp
});

const connectKeyLimiter = rateLimit({
  name: 'connect-key',
  limit: 60,
  windowMs: 60_000,
  failClosed: true,
  message: 'too many requests with this key',
  keyFn: (req) => (req.connectKey ? `key:${req.connectKey.id}` : null)
});

const connectWakeLimiter = rateLimit({
  name: 'connect-wake',
  limit: 6,
  windowMs: 10 * 60_000,
  failClosed: true,
  message: 'too many wakings with this key',
  keyFn: (req) => (req.connectKey ? `key:${req.connectKey.id}` : null)
});

// What a program tells goes to people's phones (ADR 0102): so much for a key, and for all keys of one bot.
// The bot of the server is one bot for all that write through it, counted for each organisation.
const connectTellLimiter = rateLimit({
  name: 'connect-tell',
  limit: 30,
  windowMs: 60 * 60_000,
  failClosed: true,
  message: 'too many messages with this key',
  keyFn: (req) => (req.connectKey ? `key:${req.connectKey.id}` : null)
});

const connectBotLimiter = rateLimit({
  name: 'connect-tell-bot',
  limit: 120,
  windowMs: 60 * 60_000,
  failClosed: true,
  message: 'too many messages for this bot',
  keyFn: ({ connectKey: key }) => {
    if (!key?.tell_bot_id) return null;
    return key.tells_through_home ? `home:${key.organization_id}` : `bot:${key.tell_bot_id}`;
  }
});

// A program that manages the network (ADR 0108): by address before a signature is checked, and then by its key.
const manageAddressLimiter = rateLimit({
  name: 'manage-address',
  limit: 300,
  windowMs: 60_000,
  failClosed: true,
  message: 'too many requests from this address',
  keyFn: clientIp
});

const manageKeyLimiter = rateLimit({
  name: 'manage-key',
  limit: 60,
  windowMs: 60_000,
  failClosed: true,
  message: 'too many requests with this key',
  keyFn: (req) => (req.manageKey ? `key:${req.manageKey.id}` : null)
});

// Codes of programs that want to be connected, as somebody types them.
const manageCodeLimiter = rateLimit({
  name: 'manage-code',
  limit: 5,
  windowMs: 10 * 60_000,
  failClosed: true,
  message: 'too many codes were tried: wait ten minutes',
  keyFn: (req) => (req.user ? `user:${req.user.id}` : null)
});

/**
 * Mounts the limiters for the node control API on an Express app.
 *
 * Enrolment (/challenge, /register) is metered by address. Everything else under
 * /v4/control is metered by the node's credential, with a per-address ceiling on top.
 * Kept here, rather than inline in server.js, so the tests exercise the same mounting.
 */
function mountNodeControlLimits(app, prefix = '/v4/control') {
  app.use([`${prefix}/challenge`, `${prefix}/register`], enrolmentLimiter);
  app.use(prefix, nodeAddressCeiling, (req, res, next) => {
    if (req.path === '/challenge' || req.path === '/register') return next();
    return nodeTrafficLimiter(req, res, next);
  });
}

module.exports = {
  mountNodeControlLimits,
  nodeTrafficLimiter,
  nameListLimiter,
  nodeAddressCeiling,
  nodeIdentity,
  rateLimit,
  LIMITING_DISABLED,
  loginLimiter,
  loginAddressLimiter,
  oidcStartLimiter,
  oidcFinishLimiter,
  mfaAddressLimiter,
  mfaAccountLimiter,
  mfaChallengeLimiter,
  authenticatorSetupLimiter,
  authenticatorCodeLimiter,
  passkeyAddressLimiter,
  passkeyAddLimiter,
  registerLimiter,
  invitationAcceptLimiter,
  enrolmentLimiter,
  appSigninStartLimiter,
  appSigninPollLimiter,
  appCodeAttemptLimiter,
  appApproveLimiter,
  appRefreshLimiter,
  apiLimiter,
  personLimiter,
  connectAddressLimiter,
  connectKeyLimiter,
  connectWakeLimiter,
  connectTellLimiter,
  connectBotLimiter,
  manageAddressLimiter,
  manageKeyLimiter,
  manageCodeLimiter,
  ownPasswordLimiter,
  ownerCheckInLimiter,
  vaultUnlockLimiter,
  alertTrialLimiter,
  gatewayAuthAddressLimiter,
  gatewayAuthDomainLimiter
};
