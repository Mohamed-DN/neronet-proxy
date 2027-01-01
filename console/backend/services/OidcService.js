/**
 * OidcService — sign-in through an identity provider: an organisation's own, or the shared sign-in of the Nero products
 * (ADR 0069, `strict` in the table).
 *
 * Authorization code flow with PKCE (RFC 7636) and a nonce, in OidcProtocol. State, nonce and code verifier are sealed
 * for a cookie of the browser: only the one that started a sign-in can finish it, on any control plane instance, and a
 * public endpoint makes the server remember nothing.
 *
 * The account is found by (provider, subject). It is never linked by e-mail: the provider is configured by the
 * organisation, and an e-mail claim from it says nothing about accounts in other organisations. Somebody who has an
 * account here already connects it while signed in (SharedSignIn).
 *
 * Somebody removed from the organisation stays out until they are added again here: the provider does not know about the
 * removal. An owner stays owner whatever the groups say, and so does an administrator of the platform.
 *
 * Group claims map to organisation roles only. A provider cannot grant a platform role such as super-admin, nor owner.
 * With a strict one, somebody without a group stays out.
 *
 * Each sign-in keeps its own refresh token, and the provider is asked again whenever its console session is renewed
 * (ProviderSessions).
 */

'use strict';

const crypto = require('node:crypto');
const { v4: uuidv4 } = require('uuid');
const settings = require('../config/env');
const { getPgPool } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const { CryptoShreddingService } = require('./CryptoShreddingService');
const AccountEmail = require('./AccountEmail');
const AccountName = require('./AccountName');
const Protocol = require('./OidcProtocol');
const ProviderGroups = require('./ProviderGroups');
const RoleGroups = require('./RoleGroups');
const { additionsWait } = require('./StandInState');
const { shown } = require('../utils/products');

const { OidcError } = Protocol;

// Role precedence, highest first. super-admin is listed so that mapGroupsToRole keeps
// its meaning as a pure function; provisioning never assigns it (see ORG_ROLES).
const ROLE_HIERARCHY = ['super-admin', 'admin', 'network_admin', 'auditor', 'member'];

// Roles an organisation's identity provider may grant: membership roles in that
// organisation, nothing platform wide.
const ORG_ROLES = new Set(['admin', 'network_admin', 'auditor', 'member']);

/**
 * Map identity provider groups to a role. The highest role any group maps to wins;
 * with no mapped group, defaultRole.
 */
function mapGroupsToRole(userGroups = [], groupMappings = {}, defaultRole = 'member') {
  if (!Array.isArray(userGroups)) {
    userGroups = [userGroups].filter(Boolean);
  }

  const matchedRoles = new Set();
  for (const group of userGroups) {
    if (groupMappings[group]) {
      matchedRoles.add(groupMappings[group]);
    }
  }

  for (const role of ROLE_HIERARCHY) {
    if (matchedRoles.has(role)) {
      return role;
    }
  }

  return defaultRole;
}

/** mapGroupsToRole restricted to the roles an organisation's provider may grant. */
function mapGroupsToOrgRole(userGroups, groupMappings = {}, defaultRole = 'member') {
  const allowed = {};
  for (const [group, role] of Object.entries(groupMappings || {})) {
    if (ORG_ROLES.has(role)) allowed[group] = role;
  }
  return mapGroupsToRole(userGroups, allowed, ORG_ROLES.has(defaultRole) ? defaultRole : 'member');
}

/** The role the groups in these claims give. Throws where a group is needed and there is none. */
function roleFrom(config, claims) {
  const groups = Array.isArray(claims.groups) ? claims.groups : [];
  if (!config.strict) return mapGroupsToOrgRole(groups, config.group_mappings, config.default_role);
  const mine = Object.entries(config.group_mappings).filter(([group]) => groups.includes(group));
  if (mine.length === 0) throw new OidcError(shown('This account has no access to NeroNet'), 'no_access');
  return mapGroupsToOrgRole(groups, config.group_mappings);
}

/** roleFrom, and a no is remembered: the password that a connected person has here is no way around it. */
async function askRole(config, claims) {
  try {
    return roleFrom(config, claims);
  } catch (err) {
    if (err.code === 'no_access') {
      await getPgPool().query(
        'UPDATE users SET provider_refused_at = NOW() WHERE oidc_idp_id = $1 AND oidc_sub = $2 AND provider_refused_at IS NULL',
        [config.id, claims.sub]
      );
    }
    throw err;
  }
}

async function saveOidcConfig(
  organizationId,
  {
    issuerUrl,
    clientId,
    clientSecret,
    groupMappings = {},
    defaultRole = 'member',
    enabled = true,
    strict = false,
    redirectUri = null,
    signingKeys = null,
    linkedUsePassword = false
  }
) {
  Protocol.assertProviderUrl(issuerUrl, 'issuer');
  // Stored sealed with the organisation's data key: a shred makes it unreadable.
  const sealedSecret = await CryptoShreddingService.sealForOrg(organizationId, clientSecret);

  return inTransaction(async (client) => {
    // A subject means something at its own issuer only. With another one the accounts must not be found any more, so
    // nothing of the old provider stays: its id is what they were stored with.
    await client.query('DELETE FROM organization_oidc_configs WHERE organization_id = $1 AND issuer_url <> $2', [
      organizationId,
      issuerUrl
    ]);
    const res = await client.query(
      `INSERT INTO organization_oidc_configs
         (id, organization_id, issuer_url, client_id, client_secret, group_mappings, default_role, enabled, strict,
          redirect_uri, signing_keys, linked_use_password, updated_at)
       VALUES
         ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, NOW())
       ON CONFLICT (organization_id) DO UPDATE SET
         client_id = EXCLUDED.client_id,
         client_secret = EXCLUDED.client_secret,
         group_mappings = EXCLUDED.group_mappings,
         default_role = EXCLUDED.default_role,
         enabled = EXCLUDED.enabled,
         strict = EXCLUDED.strict,
         redirect_uri = EXCLUDED.redirect_uri,
         signing_keys = EXCLUDED.signing_keys,
         linked_use_password = EXCLUDED.linked_use_password,
         trouble = NULL,
         trouble_since = NULL,
         updated_at = NOW()
       RETURNING *`,
      [
        `oidc-${uuidv4().substring(0, 8)}`,
        organizationId,
        issuerUrl,
        clientId,
        sealedSecret,
        JSON.stringify(groupMappings),
        defaultRole,
        enabled,
        strict,
        redirectUri,
        signingKeys && JSON.stringify(signingKeys),
        linkedUsePassword
      ]
    );
    return { ...res.rows[0], client_secret: clientSecret };
  });
}

async function openConfig(row) {
  if (!row) return null;
  return { ...row, client_secret: await CryptoShreddingService.openForOrg(row.organization_id, row.client_secret) };
}

async function getOidcConfig(organizationId) {
  const pool = getPgPool();
  const res = await pool.query(`SELECT * FROM organization_oidc_configs WHERE organization_id = $1`, [organizationId]);
  return openConfig(res.rows[0]);
}

async function getConfigById(id) {
  const res = await getPgPool().query('SELECT * FROM organization_oidc_configs WHERE id = $1', [id]);
  return openConfig(res.rows[0]);
}

/** Something only an administrator can put right. It is recorded once, until it is over. */
async function noteTrouble(config, trouble) {
  const { rowCount } = await getPgPool().query(
    `UPDATE organization_oidc_configs SET trouble = $2, trouble_since = NOW()
      WHERE id = $1 AND trouble IS DISTINCT FROM $2`,
    [config.id, trouble]
  );
  if (rowCount === 0) return;
  logAuditEvent({
    eventType: 'OIDC_NEEDS_ATTENTION',
    organizationId: config.organization_id,
    severity: 'critical',
    targetId: config.id,
    targetType: 'identity_provider',
    message:
      trouble === 'new_key'
        ? 'The sign-in service has a new key. Nobody new comes in through it until an administrator accepts it'
        : 'The sign-in service refuses the client secret of this server'
  });
}

async function noteWorking(config) {
  if (!config.trouble) return;
  await getPgPool().query(
    'UPDATE organization_oidc_configs SET trouble = NULL, trouble_since = NULL WHERE id = $1 AND trouble = $2',
    [config.id, config.trouble]
  );
}

const TROUBLES = ['new_key', 'client_refused'];

/** Start a sign-in at the provider of an organisation. */
async function generateAuthorizationUrl(organizationId, redirectUri) {
  const config = await getOidcConfig(organizationId);
  if (!config || !config.enabled) {
    throw new OidcError('OIDC SSO is not enabled for this organization');
  }

  let redirect;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new OidcError('redirect_uri must be an absolute URL');
  }
  if (!['https:', 'http:'].includes(redirect.protocol)) {
    throw new OidcError('redirect_uri must be an http(s) URL');
  }
  // Whoever gets the answer of the provider gets the code in it.
  const known =
    config.redirect_uri || !settings.CORS_ORIGINS.includes(redirect.origin) ? config.redirect_uri : redirectUri;
  if (redirectUri !== known) {
    throw new OidcError('redirect_uri is not a page of this console that this sign-in was set up with');
  }
  return Protocol.begin(config, { redirectUri, purpose: 'sign_in' });
}

function fallbackEmail(configId, sub) {
  const digest = crypto.createHash('sha256').update(`${configId}:${sub}`).digest('hex').slice(0, 24);
  return `oidc-${digest}@sso.invalid`;
}

/**
 * What the browser brought back, checked: who it is and the role their groups give. `use` does something with it; if that
 * fails, the session at the provider is ended again.
 */
async function comeBack({ code, state, sealedPending, purpose, accept = () => {} }, use) {
  const pending = Protocol.openPending(sealedPending, state, purpose);
  accept(pending);
  const config = await getConfigById(pending.configId);
  if (!config || !config.enabled) {
    throw new OidcError('OIDC is not enabled for this organization');
  }
  let refreshToken = null;
  try {
    const redeemed = await Protocol.redeemCode(config, code, pending);
    ({ refreshToken } = redeemed);
    const role = await askRole(config, redeemed.claims);
    const result = await use({ config, pending, role, ...redeemed });
    await noteWorking(config);
    return result;
  } catch (err) {
    if (TROUBLES.includes(err.code)) await noteTrouble(config, err.code);
    if (refreshToken) farewell(config, refreshToken);
    // A question, not a refusal.
    if (err.code === 'first_time') throw err;
    logAuditEvent({
      eventType: 'AUTH_SSO_REFUSED',
      organizationId: config.organization_id,
      severity: 'warn',
      targetId: config.id,
      targetType: 'identity_provider',
      message: `Refused somebody who came from the identity provider: ${err instanceof OidcError ? err.message : 'an error of this server'}`
    });
    throw err;
  }
}

/** Tells the provider a refresh token is not needed any more, without holding anybody. */
function farewell(config, refreshToken) {
  Protocol.revokeAtProvider(config, refreshToken).catch((err) =>
    logger.warn(`A session at the identity provider could not be ended there: ${err.message}`)
  );
}

/**
 * Redeem an authorization code and sign the user in, provisioning the account on
 * first use. signInId names what the console session will be tied to.
 */
async function exchangeCodeAndAuthenticate(organizationId, code, state, redirectUri, sealedPending) {
  const accept = (pending) => {
    if (organizationId && pending.organizationId !== organizationId) {
      throw new OidcError('OIDC state was issued for another organization');
    }
    if (redirectUri && redirectUri !== pending.redirectUri) {
      throw new OidcError('OIDC redirect_uri does not match the authorization request');
    }
  };
  return comeBack({ code, state, sealedPending, purpose: 'sign_in', accept }, async (back) => {
    const { config, claims, pending, refreshToken, role } = back;
    // Sealing may create the organisation's key, so it ends before any account is locked.
    const sealedRefresh = await CryptoShreddingService.sealForOrg(config.organization_id, refreshToken);
    const signedIn = { config, claims, organizationId: config.organization_id, mappedRole: role, isNew: pending.isNew };
    try {
      const work = async (client, mayGive) => {
        const known = await client.query('SELECT 1 FROM users WHERE oidc_idp_id = $1 AND oidc_sub = $2', [
          config.id,
          claims.sub
        ]);
        const done = await (known.rowCount > 0
          ? welcomeBack(client, { ...signedIn, mayGive })
          : provision(client, signedIn));
        const signInId = await recordSignIn(client, {
          config,
          userId: done.user.id,
          claims,
          nonce: pending.nonce,
          sealedRefresh
        });
        return { ...done, signInId, heard: await ProviderGroups.hear(client, config, done.user, claims) };
      };
      const { change, heard, tell, ...result } = await givingRole(config, claims.sub, role, (mayGive) =>
        inTransaction((client) => work(client, mayGive))
      );
      await tell?.();
      await noteRoleChange(change);
      ProviderGroups.tell(config, heard);
      return { ...result, claims };
    } catch (err) {
      if (err.notLetIn) {
        await err.notLetIn();
        throw new OidcError('The policy tests of the organization do not allow another member', 'not_let_in');
      }
      // Two first sign-ins at once, or an address taken in between.
      if (err.code === '23505') throw new OidcError('This account was just created; sign in again', 'try_again');
      throw err;
    }
  });
}

async function recordSignIn(client, { config, userId, claims, nonce, sealedRefresh }) {
  const id = uuidv4();
  await client.query(
    `INSERT INTO provider_sign_ins (id, user_id, config_id, sub, nonce, refresh_token, authenticated_at)
     -- LEAST passes over a NULL: what the provider did not say has to stay unknown, not become this moment.
     VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $7::float8 IS NOT NULL THEN LEAST(to_timestamp($7::float8), NOW()) END)`,
    [
      id,
      userId,
      config.id,
      claims.sub,
      nonce,
      sealedRefresh,
      Number.isFinite(claims.auth_time) ? claims.auth_time : null
    ]
  );
  return id;
}

async function inTransaction(work) {
  const client = await getPgPool().connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Gives somebody the role their groups name, inside the caller's transaction that has locked the account. Whoever owns the
 * organisation or runs the platform keeps what they are.
 */
async function applyRole(client, user, organizationId, mappedRole, { mayGive = false } = {}) {
  await client.query('UPDATE users SET provider_refused_at = NULL WHERE id = $1 AND provider_refused_at IS NOT NULL', [
    user.id
  ]);
  const membership = (
    await client.query('SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2 FOR UPDATE', [
      user.id,
      organizationId
    ])
  ).rows[0];
  if (user.role === 'super-admin') return { role: membership?.role || 'owner' };
  // A removal from the organisation outranks the provider.
  if (!membership) {
    throw new OidcError('This account no longer belongs to the organization', 'removed');
  }
  if (membership.role === 'owner' || membership.role === mappedRole) return { role: membership.role };
  // Changed here after givingRole looked: the next sign-in or renewal gives it.
  if (RoleGroups.givesMore(membership.role, mappedRole) && !mayGive) return { role: membership.role };
  const change = { user, organizationId, before: membership.role, after: mappedRole };
  return RoleGroups.unlessRefused(
    client,
    async () => {
      const { logged, broken } = await RoleGroups.changing(client, { organizationId, userId: user.id }, () =>
        client.query(
          'UPDATE memberships SET role = $3, updated_at = NOW() WHERE user_id = $1 AND organization_id = $2',
          [user.id, organizationId, mappedRole]
        )
      );
      return { role: mappedRole, change: { ...change, logged, broken } };
    },
    (failures) => ({ role: membership.role, change: { ...change, refused: failures } })
  );
}

/**
 * Runs `work`, which ends in applyRole or makes an account, and holds the policy lock where it gives somebody more than they
 * have: what the role opens is judged by the policy tests (RoleGroups). Most sign-ins change nothing and wait for nobody.
 */
async function givingRole(config, sub, role, work, userId = null) {
  if (role === null) return work(false);
  const { rows } = await getPgPool().query(
    `SELECT m.role FROM users u JOIN memberships m ON m.user_id = u.id AND m.organization_id = $1
      WHERE u.id = $4 OR ($4::text IS NULL AND u.oidc_idp_id = $2 AND u.oidc_sub = $3)`,
    [config.organization_id, config.id, sub, userId]
  );
  return RoleGroups.givesMore(rows[0]?.role, role) ? RoleGroups.locked(() => work(true)) : work(false);
}

async function noteRoleChange(change) {
  if (!change) return;
  const { user, organizationId, refused, logged, broken } = change;
  if (refused) {
    await RoleGroups.tellNotGiven(organizationId, {
      userId: user.id,
      username: user.username,
      role: change.after,
      failures: refused
    });
    return;
  }
  await RoleGroups.tellBroken(organizationId, user.id, broken);
  logAuditEvent({
    eventType: 'ORG_MEMBER_ROLE_CHANGE',
    organizationId: change.organizationId,
    severity: 'info',
    targetId: change.user.id,
    targetType: 'user',
    message: `The identity provider changed the role of ${change.user.username} from ${change.before} to ${change.after}`,
    ...(logged && { metadata: logged })
  });
}

async function welcomeBack(client, { config, claims, organizationId, mappedRole, mayGive }) {
  const current = (
    await client.query('SELECT * FROM users WHERE oidc_idp_id = $1 AND oidc_sub = $2 FOR UPDATE', [
      config.id,
      claims.sub
    ])
  ).rows[0];
  // A local suspension outranks the provider: signing in there does not undo it.
  if (!current || current.status !== 'active') {
    throw new OidcError('Account is suspended or revoked', 'suspended');
  }
  // The session opens in the organisation the person works in, and this provider speaks for its own only.
  if ((current.organization_id || 'org-default') !== organizationId) {
    throw new OidcError('This account works in another organization now', 'removed');
  }
  const { role, change } = await applyRole(client, current, organizationId, mappedRole, { mayGive });
  return { user: current, mappedRole: role, change };
}

/** Lets people whose account was deleted sign in through the organisation's provider again. Returns how many. */
async function forgetRemovedSignIns(organizationId, actor, { ipAddress } = {}) {
  const { rowCount } = await getPgPool().query(
    `DELETE FROM removed_sign_ins WHERE oidc_idp_id IN
        (SELECT id FROM organization_oidc_configs WHERE organization_id = $1)`,
    [organizationId]
  );
  logAuditEvent({
    eventType: 'OIDC_REMOVED_SIGN_INS_FORGOTTEN',
    organizationId,
    severity: 'warn',
    actorUserId: actor?.id,
    actorUsername: actor?.username,
    targetId: organizationId,
    targetType: 'organization',
    message: `The identity provider may give ${rowCount} deleted people a new account`,
    ipAddress
  });
  return rowCount;
}

/** Whether there are people here with a password who have not connected their account: the one who comes may be one of them. */
async function hasOwnAccounts(client, organizationId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM users WHERE COALESCE(organization_id, 'org-default') = $1 AND status = 'active' AND oidc_sub IS NULL
        AND password_hash <> 'SSO_MANAGED_ACCOUNT' LIMIT 1`,
    [organizationId]
  );
  return rowCount > 0;
}

/** Makes the account of somebody who comes for the first time. isNew: they have said that they have none here. */
async function provision(client, { config, claims, organizationId, mappedRole, isNew }) {
  // As for whatever adds somebody (middleware/standIn.js), where the path does not tell that this one is new.
  if (additionsWait()) {
    throw new OidcError('What the stand-in closed is not read yet. Until then nobody can be added', 'stand_in_waits');
  }
  // The deletion of an account outranks the provider too, until an administrator says otherwise.
  const removed = await client.query('SELECT 1 FROM removed_sign_ins WHERE oidc_idp_id = $1 AND sub_hash = $2', [
    config.id,
    crypto.createHash('sha256').update(String(claims.sub), 'utf8').digest('hex')
  ]);
  if (removed.rowCount > 0) {
    throw new OidcError('This account was deleted; an administrator of the organization can let it back in', 'deleted');
  }

  const given = AccountEmail.parse(claims.email);
  const email = given && !AccountEmail.isReserved(given) ? given : fallbackEmail(config.id, claims.sub);
  if (await AccountEmail.isTaken(client, email)) {
    // Linking here would let any organisation's provider take over the account
    // that owns this address, in whichever organisation it lives.
    throw new OidcError(
      'An account with this e-mail address already exists and is not linked to this identity provider',
      'address_taken'
    );
  }

  if (config.strict && !isNew && (await hasOwnAccounts(client, organizationId))) {
    throw new OidcError('Nobody here is connected to this person yet: they say whether they are new', 'first_time');
  }

  const inserted = await client.query(
    `INSERT INTO users
       (id, username, email, password_hash, role, organization_id, status, oidc_sub, oidc_idp_id,
        created_at, updated_at)
     VALUES
       ($1, $2, $3, 'SSO_MANAGED_ACCOUNT', 'user', $4, 'active', $5, $6, NOW(), NOW())
     RETURNING *`,
    [
      `usr-${uuidv4().substring(0, 8)}`,
      // The name in NeroID was chosen by its administrator, so a person is called the same in both. A made-up address says
      // nothing about anybody.
      await AccountName.firstFree(client, config.strict && claims.preferred_username, email === given && email),
      email,
      organizationId,
      claims.sub,
      config.id
    ]
  );
  const user = inserted.rows[0];
  const { role, tell } = await RoleGroups.comeIn(client, {
    organizationId,
    userId: user.id,
    username: user.username,
    role: mappedRole
  });
  return { user, mappedRole: role, tell };
}

module.exports = {
  OidcError,
  STATE_TTL_MS: Protocol.STATE_TTL_MS,
  ROLE_HIERARCHY,
  mapGroupsToRole,
  mapGroupsToOrgRole,
  roleFrom,
  askRole,
  saveOidcConfig,
  getOidcConfig,
  getConfigById,
  openConfig,
  noteTrouble,
  noteWorking,
  TROUBLES,
  generateAuthorizationUrl,
  comeBack,
  exchangeCodeAndAuthenticate,
  recordSignIn,
  applyRole,
  givingRole,
  noteRoleChange,
  farewell,
  inTransaction,
  forgetRemovedSignIns,
  resetCaches: Protocol.resetCaches
};
