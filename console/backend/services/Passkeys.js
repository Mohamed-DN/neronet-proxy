/**
 * Signing in with a passkey (ADR 0099): a key the phone or the computer keeps for this address, used after a finger, a
 * face or a PIN. It opens the ordinary session and nothing beyond it.
 */
const crypto = require('node:crypto');
const net = require('node:net');
const jwt = require('jsonwebtoken');
const WebAuthn = require('@simplewebauthn/server');
const { decodeAttestationObject } = require('@simplewebauthn/server/helpers');
const config = require('../config/env');
const { getPgPool } = require('../db/index');
const Sessions = require('./ConsoleSessionService');
const Mfa = require('./MfaSessionService');
const Browser = require('./BrowserContextService');
const { checkInPersonal } = require('./PersonalSwitch');
const ProviderSessions = require('./ProviderSessions');
const { SessionAuthorityError } = require('./SessionAuthority');
const logger = require('../utils/logger');
const { shown } = require('../utils/products');

const QUESTION_MS = 5 * 60 * 1000;
const MOST = 10;
// Characters of a whole answer. Without a statement of the maker, a new key with RSA takes about 1500.
const LARGEST = 16_384;
const ADDING = 'passkey-adding';
const SIGNING_IN = 'passkey-sign-in';
const TRANSPORTS = ['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb'];
// ES256, EdDSA and RS256: what phones, computers and security keys make today.
const ALGORITHMS = [-7, -8, -257];

const refuse = (status, code, message) => new SessionAuthorityError(status, message, code);
/** The same for every key that does not open an account here, whatever the reason. */
const unknown = () => refuse(401, 'passkey_unknown', 'This passkey does not open an account here');
const over = () => refuse(400, 'passkey_question_over', 'This took too long. Try again');

// A key of its own, so that what is signed here can never pass for a session and the other way round.
const signingKey = () => crypto.createHmac('sha256', config.JWT_SECRET).update('passkey question').digest();

/** Where the request comes from: an address of the console, by its own full name. */
function placeOf(origin) {
  if (!origin || origin === '*' || !config.CORS_ORIGINS.includes(origin)) {
    throw refuse(403, 'passkey_not_here', 'Passkeys are not possible at this address');
  }
  const host = new URL(origin).hostname;
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) {
    throw refuse(403, 'passkey_not_here', 'Passkeys are not possible at this address');
  }
  return { origin, host };
}

/** `kind` is whom the answer is for: a question for adding a key cannot be answered by signing in, nor the other way round. */
function ask(kind, place, more = {}) {
  const challenge = crypto.randomBytes(32).toString('base64url');
  const sealed = jwt.sign({ challenge, origin: place.origin, ...more }, signingKey(), {
    audience: kind,
    expiresIn: QUESTION_MS / 1000,
    jwtid: crypto.randomUUID()
  });
  return { challenge: Buffer.from(challenge, 'base64url'), sealed };
}

function readQuestion(sealed, kind, place) {
  let question;
  try {
    question = jwt.verify(sealed || '', signingKey(), { algorithms: ['HS256'], audience: kind });
  } catch {
    throw over();
  }
  if (question.origin !== place.origin) throw over();
  return question;
}

/**
 * Whether what confirmed this counts for the dead man's switch (PersonalSwitch), so that the browser that carries it cannot
 * read it: the question is signed and not sealed. New each time, or two of them side by side would tell.
 */
function madeBy(handle, sessionId, counts, salt = crypto.randomBytes(16).toString('base64url')) {
  const said = `${salt} ${handle} ${sessionId} ${Boolean(counts)}`;
  return `${salt}.${crypto.createHmac('sha256', signingKey()).update(said).digest('base64url')}`;
}
const wasCounted = ({ by, handle, sid }) => by === madeBy(handle, sid, true, String(by).split('.')[0]);

/** Once, also when two servers get the same answer at the same moment. */
async function spend(client, question) {
  const { rowCount } = await client.query(
    'INSERT INTO passkey_questions_used (id, expires_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
    [question.jti, new Date(question.exp * 1000)]
  );
  if (rowCount !== 1) throw over();
}

/**
 * Too long to be an answer, or given in a page inside another page. The library refuses that only when the browser also
 * names the other page.
 */
function notOurs(response) {
  try {
    if (JSON.stringify(response).length > LARGEST) return true;
    const said = JSON.parse(Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8'));
    return said.crossOrigin === true || said.topOrigin !== undefined;
  } catch {
    return true;
  }
}

/**
 * A new key speaks for itself. A statement by the maker of the device would hold certificates to read and addresses to
 * call; none is asked for, and one that comes all the same is not looked at.
 */
function speaksForItself(response) {
  try {
    const bytes = new Uint8Array(Buffer.from(response.response.attestationObject, 'base64url'));
    const made = decodeAttestationObject(bytes);
    const format = made.get('fmt');
    return format === 'none' || (format === 'packed' && !made.get('attStmt').has('x5c'));
  } catch {
    return false;
  }
}

/** Why, for the log of the server only. The library repeats what the browser sent, so it is kept to one short line. */
const noted = (what) => (err) => {
  logger.warn(`${what}: ${err.message.replace(/\p{C}+/gu, ' ').slice(0, 200)}`);
  return null;
};

/** Whether this account may have a passkey, or comes in only through the shared sign-in. */
async function closedFor(client, user) {
  if (user.password_hash === 'SSO_MANAGED_ACCOUNT') return 'use_shared_sign_in';
  return ProviderSessions.passwordIsClosed(client, user.id);
}

/** Whether the console answers at this name, and browsers have passkeys there. The page says its own: a GET has no Origin. */
const possibleAt = (host) =>
  config.CORS_ORIGINS.some((origin) => {
    try {
      return placeOf(origin).host === host;
    } catch {
      return false;
    }
  });

/** Whether the sign-in page has a reason to offer it. */
async function offered(host) {
  if (!possibleAt(host)) return false;
  const { rows } = await getPgPool().query('SELECT EXISTS (SELECT 1 FROM passkeys WHERE host = $1) AS yes', [host]);
  return rows[0].yes;
}

async function list(userId, host) {
  const pool = getPgPool();
  const user = (await pool.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
  const { state } = await Mfa.prepareFreshProof(userId);
  const { rows } = await pool.query(
    'SELECT id, name, host, synced, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at, id',
    [userId]
  );
  return {
    // Why none can be added now, in the order in which it can be put right; or null.
    not_now:
      (user && (await closedFor(pool, user)) && 'use_shared_sign_in') ||
      (user?.password_set_by_other_at && 'own_password_first') ||
      (state === 'setup' && 'authenticator_first') ||
      (!possibleAt(host) && 'passkey_not_here') ||
      (rows.length >= MOST && 'passkeys_full') ||
      null,
    code_needed: state === 'needed',
    passkeys: rows
  };
}

/** The proof of who is asking is judged here. What comes back within five minutes is only the new key. */
async function startAdding(actor, { proof, origin, counts }) {
  const place = placeOf(origin);
  const prepared = await Mfa.prepareFreshProof(actor.id);
  if (prepared.state === 'setup') throw refuse(403, 'authenticator_first', 'Connect an authenticator app first');
  return Sessions.transaction(async (client) => {
    const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [actor.id])).rows[0];
    if (!user || user.status !== 'active') throw refuse(401, null, 'Active account required');
    const closed = await closedFor(client, user);
    if (closed) throw refuse(403, closed, 'Sign in with the shared sign-in');
    // Whoever chose the password could add a key of theirs with it, and the person's own password would leave it there.
    if (user.password_set_by_other_at)
      throw refuse(403, 'own_password_first', 'Choose a password of your own before adding a passkey');
    const mine = (
      await client.query('SELECT credential_id, handle, transports FROM passkeys WHERE user_id = $1', [user.id])
    ).rows;
    if (mine.length >= MOST) throw refuse(409, 'passkeys_full', 'Remove a passkey before adding another');
    const proved = await Mfa.applyFreshProof(client, user.id, prepared, proof);
    if (proved !== 'ok') throw refuse(400, `second_factor_${proved}`, 'A code of your own authenticator is needed');

    const handle = mine[0]?.handle ?? crypto.randomBytes(32).toString('base64url');
    const question = ask(ADDING, place, {
      handle,
      by: madeBy(handle, actor.sessionId, counts),
      user: user.id,
      sid: actor.sessionId,
      epoch: String(user.console_auth_epoch)
    });
    const options = await WebAuthn.generateRegistrationOptions({
      rpName: shown('NeroNet'),
      rpID: place.host,
      userName: user.username,
      userID: new Uint8Array(Buffer.from(handle, 'base64url')),
      challenge: question.challenge,
      timeout: QUESTION_MS,
      attestationType: 'none',
      supportedAlgorithmIDs: ALGORITHMS,
      excludeCredentials: mine.map((key) => ({ id: key.credential_id, transports: key.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
    });
    return { options, sealed: question.sealed };
  });
}

const cleanName = (name) =>
  String(name ?? '')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, 60);

async function finishAdding(actor, { sealed, response, name, origin }) {
  const place = placeOf(origin);
  const question = readQuestion(sealed, ADDING, place);
  if (question.user !== actor.id || question.sid !== actor.sessionId) throw over();
  const notMade = () => refuse(400, 'passkey_not_made', 'The passkey could not be added');
  const called = cleanName(name);
  if (!called) throw refuse(400, 'passkey_name_needed', 'Give the passkey a name');
  if (notOurs(response) || !speaksForItself(response)) throw notMade();
  const checked = await WebAuthn.verifyRegistrationResponse({
    response,
    expectedChallenge: question.challenge,
    expectedOrigin: place.origin,
    expectedRPID: place.host,
    requireUserVerification: true,
    supportedAlgorithmIDs: ALGORITHMS
  }).catch(noted('A passkey was not added'));
  if (!checked?.verified) throw notMade();
  const { credential, credentialBackedUp } = checked.registrationInfo;

  return Sessions.transaction(async (client) => {
    const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [actor.id])).rows[0];
    // The password, the authenticator or the standing of the account changed since the question.
    if (!user || user.status !== 'active' || String(user.console_auth_epoch) !== question.epoch) throw over();
    await Sessions.lockFamily(client, user.id, actor.sessionId);
    await spend(client, question);
    const { rows } = await client.query('SELECT COUNT(*)::int AS n FROM passkeys WHERE user_id = $1', [user.id]);
    if (rows[0].n >= MOST) throw refuse(409, 'passkeys_full', 'Remove a passkey before adding another');
    const added = await client.query(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, uses, transports, host, name, synced, handle, checks_in)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (credential_id) DO NOTHING
       RETURNING id, name, host, synced, created_at, last_used_at`,
      [
        crypto.randomUUID(),
        user.id,
        credential.id,
        Buffer.from(credential.publicKey),
        credential.counter,
        (credential.transports || []).filter((t) => TRANSPORTS.includes(t)),
        place.host,
        called,
        credentialBackedUp,
        question.handle,
        wasCounted(question)
      ]
    );
    if (added.rowCount !== 1) throw notMade();
    return added.rows[0];
  });
}

/** It only closes, so no proof is asked for. The session it is done in stays, also when this key opened it. */
async function remove(actor, id) {
  if (!Sessions.validSessionId(id)) throw refuse(404, 'no_such_passkey', 'No such passkey of yours');
  return Sessions.transaction(async (client) => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [actor.id]);
    const { rows } = await client.query(
      `SELECT id FROM console_sessions
        WHERE user_id = $1 AND passkey_id = $2 AND id <> $3 AND revoked_at IS NULL ORDER BY id FOR UPDATE`,
      [actor.id, id, actor.sessionId]
    );
    const gone = await client.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2 RETURNING id, name', [
      id,
      actor.id
    ]);
    if (gone.rowCount !== 1) throw refuse(404, 'no_such_passkey', 'No such passkey of yours');
    for (const session of rows) await Sessions.revokeFamily(client, actor.id, session.id, 'passkey_removed');
    return gone.rows[0];
  });
}

/** Names nobody: the device shows the keys it has for this address. */
async function startSignIn(origin) {
  const place = placeOf(origin);
  const question = ask(SIGNING_IN, place);
  const options = await WebAuthn.generateAuthenticationOptions({
    rpID: place.host,
    challenge: question.challenge,
    timeout: QUESTION_MS,
    userVerification: 'required'
  });
  return { options, sealed: question.sealed };
}

const FIND = 'SELECT * FROM passkeys WHERE credential_id = $1 AND host = $2';

/** Returns { session, passkey }, or { copied: passkey } for a key that counts and did not count up. */
async function signIn({ sealed, response, origin, ipAddress, browser = null }) {
  const place = placeOf(origin);
  const question = readQuestion(sealed, SIGNING_IN, place);
  if (typeof response?.id !== 'string' || response.id.length > 2048 || notOurs(response)) throw unknown();
  const found = (await getPgPool().query(FIND, [response.id, place.host])).rows[0];
  if (!found) throw unknown();
  const checked = await WebAuthn.verifyAuthenticationResponse({
    response,
    expectedChallenge: question.challenge,
    expectedOrigin: place.origin,
    expectedRPID: place.host,
    requireUserVerification: true,
    // How often it was used is judged below, under the lock.
    credential: { id: found.credential_id, publicKey: new Uint8Array(found.public_key), counter: 0 }
  }).catch(noted('A passkey was refused'));
  if (!checked?.verified) throw unknown();
  if (response.response.userHandle !== found.handle) throw unknown();
  const uses = checked.authenticationInfo.newCounter;

  return Sessions.transaction(async (client) => {
    // The account first, as everywhere; then the key as it is now.
    const user = (await client.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [found.user_id])).rows[0];
    const admitted = browser
      ? await Browser.admitOperation(client, browser.proof, browser.operationId, ['login'])
      : null;
    const key = (await client.query(`${FIND} FOR UPDATE`, [response.id, place.host])).rows[0];
    if (!user || !key || key.id !== found.id || key.user_id !== user.id) throw unknown();
    await spend(client, question);
    if (user.status !== 'active') throw refuse(403, 'suspended', 'Account is suspended or revoked');
    const closed = await closedFor(client, user);
    if (closed) throw refuse(403, closed, 'Sign in with the shared sign-in');
    const before = Number(key.uses);
    if ((uses > 0 || before > 0) && uses <= before) return { copied: { id: key.id, name: key.name }, user };
    await client.query('UPDATE passkeys SET uses = $2, synced = $3, last_used_at = NOW() WHERE id = $1', [
      key.id,
      uses,
      checked.authenticationInfo.credentialBackedUp
    ]);
    const session = await Sessions.issueSessionWithClient(client, {
      user: { ...user, compartment_access: 'standard' },
      ipAddress,
      checksIn: key.checks_in
    });
    await client.query('UPDATE console_sessions SET passkey_id = $2 WHERE id = $1', [
      jwt.decode(session.token).sid,
      key.id
    ]);
    // The person is there, as with their own password, unless the key was made with one that does not count (ADR 0101).
    await checkInPersonal(client, user.id, key.checks_in);
    if (admitted) session.browser = await Browser.recordIssuance(client, admitted, session, { select: false });
    return { session, passkey: { id: key.id, name: key.name } };
  });
}

module.exports = { QUESTION_MS, offered, list, startAdding, finishAdding, remove, startSignIn, signIn };
