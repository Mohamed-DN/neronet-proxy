/**
 * The shared sign-in of the Nero products (ADR 0069): setting it up, and connecting an account that is here already.
 *
 * Off until an administrator of the platform, signed in with their own password here, turns it on. That is when it comes
 * to be trusted: its keys are shown, compared with what its own server prints, and stored. A key that turns up later
 * counts only once an administrator has accepted it the same way.
 *
 * It is connected to one organisation, and can make somebody an administrator of it or a member. NeroNet works without it,
 * and whoever owns the organisation or runs the platform can always come in with their own password.
 */

'use strict';

const config = require('../config/env');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const { SHARED, mark } = require('./PersonalSwitch');
const Oidc = require('./OidcService');
const Protocol = require('./OidcProtocol');
const ProviderSessions = require('./ProviderSessions');
const ProviderGroups = require('./ProviderGroups');
const { ROLE_HIERARCHY } = Oidc;
const { OidcError } = Protocol;

const RETURN_PATH = '/oidc/callback';
/** What a group is called there, before the domain, and what it is here. */
const GROUPS = { nero_neronet_admin: 'admin', nero_neronet_member: 'member' };

class SharedSignInError extends OidcError {
  constructor(status, message, code) {
    super(message, code);
    this.status = status;
  }
}

const refuse = (status, message, code) => {
  throw new SharedSignInError(status, message, code);
};

const groupMappings = (issuer) => {
  const { hostname } = new URL(issuer);
  return Object.fromEntries(Object.entries(GROUPS).map(([name, role]) => [`${name}@${hostname}`, role]));
};

/** The one connection there is, on or off, or null. */
async function connection() {
  const { rows } = await getPgPool().query('SELECT * FROM organization_oidc_configs WHERE strict');
  return rows[0] || null;
}

/** What the sign-in page needs to know, for anybody. */
async function offer() {
  const row = await connection();
  return row?.enabled ? { enabled: true, host: new URL(row.issuer_url).host } : { enabled: false };
}

async function enabledConfig() {
  const row = await connection();
  if (!row?.enabled) refuse(404, 'The shared sign-in is not turned on', 'not_enabled');
  return Oidc.openConfig(row);
}

/**
 * Starts a sign-in. fresh: the person has to prove there again who they are, also when they are signed in. isNew: they have been
 * asked, and have no account here yet.
 */
async function start({ fresh = false, isNew = false } = {}) {
  const row = await enabledConfig();
  return Protocol.begin(row, {
    redirectUri: row.redirect_uri,
    purpose: 'sign_in',
    prompt: fresh ? 'login' : undefined,
    isNew
  });
}

// ---------------------------------------------------------------------------
// The connection, for administrators of the platform
// ---------------------------------------------------------------------------

/** The address the browser comes back to: a page of this console, at an address it is reached at. */
function returnAddress(value) {
  const url = Protocol.assertProviderUrl(value, 'return address');
  if (!config.CORS_ORIGINS.includes(url.origin) || value !== `${url.origin}${RETURN_PATH}`) {
    refuse(400, `The return address must be ${RETURN_PATH} at an address of this console`, 'bad_return_address');
  }
  return value;
}

const visibleKeys = (keys) => (keys || []).map(({ kid, thumbprint }) => ({ kid, thumbprint }));

/** What stands at an address, for the administrator to compare before anything is stored. */
async function look(issuerUrl) {
  if (typeof issuerUrl !== 'string') refuse(400, 'issuer_url is required', 'bad_address');
  const { keys } = await Protocol.keysToAccept(issuerUrl);
  return { issuer_url: issuerUrl, keys: visibleKeys(keys), groups: groupMappings(issuerUrl) };
}

/** The published keys, if they are exactly those the administrator saw. */
async function acceptedKeys(issuerUrl, thumbprints) {
  const { keys } = await Protocol.keysToAccept(issuerUrl);
  const seen = new Set(Array.isArray(thumbprints) ? thumbprints : []);
  if (seen.size !== keys.length || !keys.every((k) => seen.has(k.thumbprint))) {
    refuse(409, 'The keys are not the ones that were shown: compare them again', 'keys_changed');
  }
  if (new Set(keys.map((k) => k.kid)).size !== keys.length) {
    refuse(409, 'Two keys go by the same name', 'keys_changed');
  }
  return keys;
}

async function status() {
  const row = await connection();
  if (!row) return { configured: false };
  const { rows } = await getPgPool().query(
    `SELECT COUNT(*)::int AS people,
            COUNT(*) FILTER (WHERE password_hash = 'SSO_MANAGED_ACCOUNT')::int AS people_without_password,
            COUNT(*) FILTER (WHERE password_hash <> 'SSO_MANAGED_ACCOUNT' AND provider_refused_at IS NOT NULL)::int AS people_refused
       FROM users WHERE oidc_idp_id = $1 AND oidc_sub IS NOT NULL`,
    [row.id]
  );
  return {
    configured: true,
    enabled: row.enabled,
    organization_id: row.organization_id,
    issuer_url: row.issuer_url,
    client_id: row.client_id,
    redirect_uri: row.redirect_uri,
    groups: row.group_mappings,
    linked_use_password: row.linked_use_password,
    keys: visibleKeys(row.signing_keys),
    trouble: row.trouble,
    trouble_since: row.trouble_since,
    ...rows[0]
  };
}

function record(
  actor,
  eventType,
  message,
  { ipAddress, row, targetId, targetType = 'identity_provider', severity = 'warn' }
) {
  logAuditEvent({
    eventType,
    organizationId: row.organization_id,
    severity,
    actorUserId: actor?.id,
    actorUsername: actor?.username,
    targetId: targetId || row.id,
    targetType,
    message,
    ipAddress
  });
}

/** Sets it up and turns it on. Without a client secret the stored one stays, for the same provider. */
async function setUp(input, actor, { ipAddress } = {}) {
  const { issuer_url: issuerUrl, client_id: clientId, redirect_uri: redirectUri, keys } = input;
  const organizationId = input.organization_id || 'org-default';
  if (typeof issuerUrl !== 'string') refuse(400, 'issuer_url is required', 'bad_address');
  if (typeof clientId !== 'string' || !clientId || clientId.length > 255)
    refuse(400, 'client_id is required', 'incomplete');
  returnAddress(redirectUri);
  const known = await getPgPool().query('SELECT 1 FROM organizations WHERE id = $1 AND destroyed_at IS NULL', [
    organizationId
  ]);
  if (known.rowCount === 0) refuse(404, 'Organization not found', 'no_organization');

  const existing = await connection();
  if (existing && existing.organization_id !== organizationId) {
    refuse(409, 'The shared sign-in is connected to another organization: remove it there first', 'already_set_up');
  }
  // Another issuer is another provider: the people of the old one are nobody there.
  if (existing && existing.issuer_url !== issuerUrl) {
    refuse(409, 'Another sign-in service is set up: remove it first', 'already_set_up');
  }
  // An organisation has one provider. Replacing its own in passing would shut out everybody who comes in through it.
  if (!existing && (await Oidc.getOidcConfig(organizationId))) {
    refuse(409, 'This organization has an identity provider of its own', 'other_provider');
  }
  let clientSecret = input.client_secret;
  if (!clientSecret && existing?.issuer_url === issuerUrl && existing.client_id === clientId) {
    clientSecret = (await Oidc.openConfig(existing)).client_secret;
  }
  if (typeof clientSecret !== 'string' || !clientSecret) refuse(400, 'client_secret is required', 'incomplete');

  const row = await Oidc.saveOidcConfig(organizationId, {
    issuerUrl,
    clientId,
    clientSecret,
    groupMappings: groupMappings(issuerUrl),
    strict: true,
    redirectUri,
    signingKeys: await acceptedKeys(issuerUrl, keys),
    linkedUsePassword: input.linked_use_password === true
  });
  record(actor, 'SHARED_SIGN_IN_TURNED_ON', `The shared sign-in at ${issuerUrl} was set up by ${actor.username}`, {
    ipAddress,
    row
  });
  return status();
}

async function existingConnection() {
  const row = await connection();
  if (!row) refuse(404, 'The shared sign-in is not set up', 'not_enabled');
  return row;
}

async function acceptKeys(thumbprints, actor, { ipAddress } = {}) {
  const row = await existingConnection();
  const keys = await acceptedKeys(row.issuer_url, thumbprints);
  await getPgPool().query(
    `UPDATE organization_oidc_configs SET signing_keys = $2::jsonb,
            trouble = NULLIF(trouble, 'new_key'), trouble_since = CASE WHEN trouble = 'new_key' THEN NULL ELSE trouble_since END
      WHERE id = $1`,
    [row.id, JSON.stringify(keys)]
  );
  const names = keys.map((k) => k.thumbprint).join(', ');
  record(actor, 'SHARED_SIGN_IN_KEY_ACCEPTED', `${actor.username} accepted the keys of the shared sign-in: ${names}`, {
    ipAddress,
    row
  });
  return status();
}

/** Turning it off ends the sessions that came through it when they are next renewed. Accounts stay. */
async function change({ enabled, linked_use_password: linkedUsePassword }, actor, { ipAddress } = {}) {
  const row = await existingConnection();
  for (const value of [enabled, linkedUsePassword]) {
    if (value !== undefined && typeof value !== 'boolean') refuse(400, 'true or false is needed', 'incomplete');
  }
  await getPgPool().query(
    `UPDATE organization_oidc_configs SET enabled = COALESCE($2, enabled),
            linked_use_password = COALESCE($3, linked_use_password) WHERE id = $1`,
    [row.id, enabled ?? null, linkedUsePassword ?? null]
  );
  const now = await status();
  record(
    actor,
    'SHARED_SIGN_IN_CHANGED',
    `${actor.username} left the shared sign-in ${now.enabled ? 'on' : 'off'}; people connected to it ${
      now.linked_use_password ? 'may' : 'may not'
    } use their password here`,
    { ipAddress, row }
  );
  return now;
}

/**
 * Takes away what the shared sign-in gave an account that was here before it: whoever connected keeps the lower of the
 * role from then and the role of now. An account it made has no role from before, and stays what it is.
 */
async function takeBack(client, user, organizationId) {
  const { rows } = await client.query(
    'SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR UPDATE',
    [user.id, organizationId]
  );
  const lower = Math.max(ROLE_HIERARCHY.indexOf(rows[0]?.role), ROLE_HIERARCHY.indexOf(user.oidc_role_before));
  const { change } =
    rows.length > 0 && lower >= 0 ? await Oidc.applyRole(client, user, organizationId, ROLE_HIERARCHY[lower]) : {};
  await client.query(
    `UPDATE users SET oidc_sub = NULL, oidc_idp_id = NULL, oidc_linked_at = NULL, oidc_role_before = NULL,
            updated_at = NOW() WHERE id = $1`,
    [user.id]
  );
  return change;
}

/**
 * Forgets it. Accounts it made stay, and need a password from an administrator to come in again: with such people it is
 * refused until the administrator says they know. Everybody else is disconnected.
 */
async function remove(actor, { ipAddress, leavePeople = false } = {}) {
  const row = await existingConnection();
  const { people_without_password: stranded } = await status();
  if (stranded > 0 && !leavePeople) {
    refuse(409, `${stranded} people could not come in any more: give them a password first`, 'people_without_password');
  }
  const changes = await Oidc.inTransaction(async (client) => {
    const done = [];
    const disconnectAll = async () => {
      const { rows } = await client.query(
        `SELECT * FROM users WHERE oidc_idp_id = $1 AND password_hash <> 'SSO_MANAGED_ACCOUNT' ORDER BY id FOR UPDATE`,
        [row.id]
      );
      for (const user of rows) done.push(await takeBack(client, user, row.organization_id));
    };
    await disconnectAll();
    // This waits for whoever is connecting at this moment, so they are found the second time.
    await client.query('DELETE FROM organization_oidc_configs WHERE id = $1', [row.id]);
    await disconnectAll();
    return done;
  });
  for (const change of changes) await Oidc.noteRoleChange(change);
  record(actor, 'SHARED_SIGN_IN_REMOVED', `${actor.username} removed the shared sign-in`, { ipAddress, row });
}

/** Fills a group of the organisation from one of NeroID, or with null no longer. */
async function tieGroup(groupId, name, actor, { ipAddress } = {}) {
  const row = await existingConnection();
  const { group, before, after } = await ProviderGroups.tie(row.organization_id, groupId, name);
  record(
    actor,
    'ACCESS_GROUP_TIED',
    after
      ? `${actor.username} let ${after} fill the group ${group.name}`
      : `${actor.username} emptied the group ${group.name}, which ${before || 'nothing'} filled`,
    { ipAddress, row, targetId: group.id, targetType: 'access_group' }
  );
  return { id: group.id, provider_group: after ?? null };
}

// ---------------------------------------------------------------------------
// An account that is here already
// ---------------------------------------------------------------------------

/** The session began with a password of this server, not at the provider. */
async function isLocalSession(sessionId) {
  const { rows } = await getPgPool().query('SELECT provider_sign_in_id FROM console_sessions WHERE id = $1', [
    sessionId
  ]);
  return rows.length > 0 && rows[0].provider_sign_in_id === null;
}

async function person(client, userId, { lock = false } = {}) {
  // In a statement of its own: one that waits for the lock reads only the locked row again, not what is joined to it.
  if (lock) await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [userId]);
  const { rows } = await client.query(
    `SELECT u.*, c.strict, c.enabled, c.linked_use_password,
            EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.role = 'owner'
                       AND m.organization_id = c.organization_id) AS owns
       FROM users u LEFT JOIN organization_oidc_configs c ON c.id = u.oidc_idp_id
      WHERE u.id = $1`,
    [userId]
  );
  return rows[0];
}

const isConnected = (user) => Boolean(user.oidc_sub && user.strict !== null);
const hasPassword = (user) => user.password_hash !== 'SSO_MANAGED_ACCOUNT';

/** What the settings of an account show about it. */
async function ofAccount(userId, sessionId) {
  const row = await connection();
  const user = await person(getPgPool(), userId);
  const connected = isConnected(user) && user.strict;
  return {
    available: Boolean(row?.enabled) && (user.organization_id || 'org-default') === row.organization_id,
    host: row ? new URL(row.issuer_url).host : null,
    connected,
    connected_at: connected ? user.oidc_linked_at : null,
    has_password: hasPassword(user),
    may_use_password: hasPassword(user) && !ProviderSessions.mustUseProvider(user),
    this_session_is_shared: !(await isLocalSession(sessionId))
  };
}

/** The caller has just proved with their password who they are here; now they prove it there. */
async function startConnecting(user, sessionId, counts) {
  const row = await enabledConfig();
  if (!(await isLocalSession(sessionId))) {
    refuse(403, 'Sign in with your password here first', 'local_sign_in_needed');
  }
  await mayConnect(await person(getPgPool(), user.id), row);
  return Protocol.begin(row, {
    redirectUri: row.redirect_uri,
    purpose: 'connect',
    prompt: 'login',
    userId: user.id,
    sessionId,
    // Sealed, and as a number: true and false differ in length.
    counts: Number(counts)
  });
}

function mayConnect(user, row) {
  if (isConnected(user)) refuse(409, 'This account is connected already', 'already_connected');
  if ((user.organization_id || 'org-default') !== row.organization_id) {
    refuse(403, 'The shared sign-in belongs to another organization', 'other_organization');
  }
}

async function finishConnecting({ code, state, sealedPending }, user, sessionId, { ipAddress } = {}) {
  const accept = (pending) => {
    if (pending.userId !== user.id || pending.sessionId !== sessionId) {
      throw new OidcError('This was started by somebody else', 'attempt_unknown');
    }
  };
  return Oidc.comeBack({ code, state, sealedPending, purpose: 'connect', accept }, async (back) => {
    const { config: row, claims, pending, refreshToken, role } = back;
    // Somebody else may still be signed in there, in this browser.
    if (!(claims.auth_time >= pending.startedAt / 1000 - Protocol.CLOCK_TOLERANCE_S)) {
      throw new OidcError('The sign-in service did not ask who you are', 'not_fresh');
    }
    const sealedRefresh = await CryptoShreddingService.sealForOrg(row.organization_id, refreshToken);
    let done;
    try {
      const work = async (client, mayGive) => {
        const current = await person(client, user.id, { lock: true });
        if (!current || current.status !== 'active')
          throw new OidcError('Account is suspended or revoked', 'suspended');
        mayConnect(current, row);
        // Held until this is done, so that a removal of the connection does not miss this person.
        const there = await client.query('SELECT 1 FROM organization_oidc_configs WHERE id = $1 FOR KEY SHARE', [
          row.id
        ]);
        if (there.rowCount === 0) refuse(404, 'The shared sign-in is not set up', 'not_enabled');
        const taken = await client.query('SELECT 1 FROM users WHERE oidc_idp_id = $1 AND oidc_sub = $2', [
          row.id,
          claims.sub
        ]);
        if (taken.rowCount > 0) {
          refuse(409, 'That sign-in is connected to another account here', 'connected_elsewhere');
        }
        const before = await client.query('SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2', [
          user.id,
          row.organization_id
        ]);
        await client.query(
          `UPDATE users SET oidc_idp_id = $2, oidc_sub = $3, oidc_linked_at = NOW(), oidc_role_before = $4,
                  updated_at = NOW() WHERE id = $1`,
          [user.id, row.id, claims.sub, before.rows[0]?.role ?? null]
        );
        await mark(client, user.id, [[SHARED, Boolean(pending.counts)]]);
        const { change: roleChange } = await Oidc.applyRole(client, current, row.organization_id, role, {
          mayGive
        });
        // Whoever may no longer use their password goes on in this session as one of the shared sign-in, asked again as
        // all of those are. The others keep a session of their own.
        const adopted = ProviderSessions.mustUseProvider(await person(client, user.id));
        if (adopted) {
          const signInId = await Oidc.recordSignIn(client, {
            config: row,
            userId: user.id,
            claims,
            nonce: pending.nonce,
            sealedRefresh
          });
          await require('./ConsoleSessionService').adoptProviderSignIn(client, user.id, sessionId, signInId);
        }
        return { roleChange, adopted, heard: await ProviderGroups.hear(client, row, user, claims) };
      };
      done = await Oidc.givingRole(
        row,
        claims.sub,
        role,
        (mayGive) => Oidc.inTransaction((client) => work(client, mayGive)),
        user.id
      );
    } catch (err) {
      if (err.code === '23505') refuse(409, 'That sign-in is connected to another account here', 'connected_elsewhere');
      throw err;
    }
    await Oidc.noteRoleChange(done.roleChange);
    ProviderGroups.tell(row, done.heard);
    if (!done.adopted) Oidc.farewell(row, refreshToken);
    record(user, 'SHARED_SIGN_IN_CONNECTED', `${user.username} connected their account to the shared sign-in`, {
      ipAddress,
      row,
      targetId: user.id,
      targetType: 'user'
    });
    return ofAccount(user.id, sessionId);
  });
}

/**
 * One's own account. Whoever may come in only through the shared sign-in leaves it with a yes from there at this moment:
 * their password alone would undo a block.
 */
async function leave(user, sessionId, { ipAddress } = {}) {
  if (await ProviderSessions.passwordIsClosed(getPgPool(), user.id)) {
    const answer = await ProviderSessions.confirm(sessionId, user.id);
    if (!answer.active) refuse(401, answer.reason, answer.code);
  }
  return disconnect(user.id, user, { ipAddress, ownSession: sessionId });
}

/**
 * Takes the connection of an account away, by the person or by an administrator for somebody who can no longer sign in
 * there. Sessions that came through it end, and takeBack says which role is left.
 */
async function disconnect(userId, actor, { ipAddress, ownSession = null } = {}) {
  const done = await Oidc.inTransaction(async (client) => {
    const user = await person(client, userId, { lock: true });
    if (!user) refuse(404, 'User not found', 'no_account');
    if (!isConnected(user) || !user.strict) refuse(409, 'This account is not connected', 'not_connected');
    if (!hasPassword(user))
      refuse(409, 'There is no other way into this account: it needs a password first', 'no_other_way');
    if (
      ownSession &&
      ProviderSessions.mustUseProvider(user) &&
      !(await ProviderSessions.justConfirmed(client, ownSession, user))
    ) {
      refuse(503, 'The sign-in service did not confirm this session', 'try_again');
    }
    const row = (await client.query('SELECT * FROM organization_oidc_configs WHERE id = $1', [user.oidc_idp_id]))
      .rows[0];
    const sessions = await client.query(
      `SELECT s.id FROM console_sessions s JOIN provider_sign_ins p ON p.id = s.provider_sign_in_id
        WHERE s.user_id = $1 AND p.config_id = $2 AND s.revoked_at IS NULL ORDER BY s.id`,
      [userId, row.id]
    );
    for (const session of sessions.rows) {
      await require('./ConsoleSessionService').revokeFamily(client, userId, session.id, 'identity_provider');
    }
    const roleChange = await takeBack(client, user, row.organization_id);
    return { user, row, roleChange, sessions: sessions.rows.map((s) => s.id) };
  });
  await Oidc.noteRoleChange(done.roleChange);
  record(actor, 'SHARED_SIGN_IN_DISCONNECTED', `${done.user.username} was disconnected from the shared sign-in`, {
    ipAddress,
    row: done.row,
    targetId: userId,
    targetType: 'user'
  });
  return { ended_sessions: done.sessions };
}

module.exports = {
  offer,
  start,
  look,
  status,
  setUp,
  acceptKeys,
  change,
  remove,
  tieGroup,
  isLocalSession,
  ofAccount,
  startConnecting,
  finishConnecting,
  leave,
  disconnect,
  person,
  takeBack
};
