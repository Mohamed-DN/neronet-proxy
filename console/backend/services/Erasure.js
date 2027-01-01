/**
 * What two administrators erase together (ADR 0107): one organisation, or everything of the network. Both end with what they say
 * or change nothing: they run in the transaction of the approval.
 */
const { clearValkey } = require('../db/valkey');
const { seedOf, settle } = require('./AccountHome');
const AclEngine = require('./AclEngine');
const ConsoleSessionService = require('./ConsoleSessionService');
const RevocationEngine = require('./RevocationEngine');
const { ERASED, ERASED_LAST, STAYS } = require('./erasureTables');

const DEFAULT_ORG = 'org-default';
/** How long the erasure of the network waits for whoever is writing. */
const WAITS = '5s';
/** Long histories of devices. Emptied at once: row by row with each device they could take minutes. */
const HISTORIES = ['node_metric_samples', 'node_native_telemetry', 'node_telemetry_history', 'system_metrics'];
/** Columns with an organisation that are no reference to it, so that its rows do not go with it. */
const BY_COLUMN = {
  alerts_told: 'organization_id',
  app_device_codes: 'approved_organization_id',
  app_key_bans: 'organization_id',
  app_sessions: 'organization_id',
  stand_in_held: 'organization_id'
};

const refusal = (code, message, fields) => Object.assign(new Error(message), { status: 409, code, ...fields });

/** The empty organisation that a new server starts with. Without it the first account cannot be made. */
async function makeDefaultOrganization(client) {
  await client.query(
    `INSERT INTO organizations (id, name, slug, default_policy, search_domain)
     VALUES ('org-default', 'Default Organization', 'default-org', 'open', 'default-org.neronet')`
  );
  await client.query(
    `INSERT INTO organization_modules (organization_id, module_id, enabled)
     SELECT 'org-default', unnest(ARRAY['nuke', 'deniability', 'onion']), TRUE`
  );
  await client.query(
    `INSERT INTO compartments (id, organization_id, name, slug, subnet_cidr, is_hidden)
     VALUES ('cmp-org-default', 'org-default', 'Default Compartment', 'default', '100.64.0.0/24', FALSE)`
  );
}

/** What belongs to these organisations, and they themselves. Their people are left without one. */
async function emptyOrganizations(client, ids, { actorId, reason }) {
  const { rows: nodes } = await client.query(
    `SELECT id FROM nodes WHERE COALESCE(organization_id, '${DEFAULT_ORG}') = ANY($1::text[])`,
    [ids]
  );
  const gone = nodes.map((node) => node.id);
  await RevocationEngine.revokeNodeKeys(gone, { reason, actorId, client });
  // First, while their sub-networks say which of them were hidden.
  await client.query('DELETE FROM nodes WHERE id = ANY($1::text[])', [gone]);
  for (const [table, column] of Object.entries(BY_COLUMN)) {
    if (!STAYS[table]) await client.query(`DELETE FROM ${table} WHERE ${column} = ANY($1::text[])`, [ids]);
  }
  await client.query('DELETE FROM organizations WHERE id = ANY($1::text[])', [ids]);
}

/** Erases an organisation with the accounts that belong to no other. Of it stays that it was erased, and its entries in the log. */
async function eraseOrganization(client, afterCommit, orgId, { initiatorId, approverId }) {
  const { rows: people } = await client.query(
    `SELECT u.id, u.username, u.role, u.organization_id, u.totp_secret,
            (SELECT m.organization_id FROM memberships m WHERE m.user_id = u.id AND m.organization_id <> $1
              ORDER BY m.created_at, m.id LIMIT 1) AS other
       FROM users u
      WHERE u.organization_id = $1
         OR ($1 = '${DEFAULT_ORG}' AND u.organization_id IS NULL AND u.removed_from_organization_id IS NULL)
      -- Who approves goes last: what somebody leaves in another organisation may pass to them on the way.
      ORDER BY u.id = $2, u.id FOR UPDATE OF u`,
    [orgId, approverId]
  );
  const staying = people.filter((person) => person.role === 'super-admin' || person.other);
  const leaving = people.filter((person) => !staying.includes(person));
  for (const person of staying) person.seed = await seedOf(client, person);

  await emptyOrganizations(client, [orgId], {
    actorId: approverId,
    reason: 'organization_shredded'
  });
  await client.query('DELETE FROM app_key_bans WHERE organization_id = $1', [orgId]);
  for (const person of leaving) {
    await require('./AccountRemoval').closeAccount(client, afterCommit, person, {
      actor: { id: approverId },
      reason: 'organization_shredded'
    });
  }

  if (orgId === DEFAULT_ORG) {
    // A server needs it: it starts again, empty.
    await makeDefaultOrganization(client);
  } else {
    await client.query(
      `INSERT INTO organizations (id, name, slug, destroyed_at) VALUES ($1, 'Erased organization', $1, NOW())`,
      [orgId]
    );
    await client.query(
      `INSERT INTO organization_keys (organization_id, key_epoch, encrypted_dek, dek_hash, status, shredded_at)
       VALUES ($1, 1, 'SHREDDED', 'SHREDDED', 'destroyed', NOW())`,
      [orgId]
    );
  }
  const homeless = staying.filter((person) => !person.other);
  if (homeless.length > 0) await giveHome(client, homeless, orgId);
  for (const person of staying) {
    if (person.other) await settle(client, person, person.other, person.seed);
    await ConsoleSessionService.revokeUserSessionsWithClient(client, person.id);
  }
  await client.query(
    "UPDATE nuke_authorizations SET status = 'cancelled' WHERE target_type = 'organization' AND target_id = $1 AND status = 'pending'",
    [orgId]
  );
  await AclEngine.bumpEpoch('acl', client);
  afterCommit.push(() => AclEngine.bumpNetmap());
  return {
    deleted: leaving.length,
    kept: staying.length,
    event: {
      eventType: 'ORG_CRYPTO_SHREDDED',
      organizationId: orgId,
      severity: 'critical',
      actorUserId: approverId,
      targetId: orgId,
      targetType: 'organization',
      message: `Organization ${orgId} erased with dual authorization (${initiatorId} + ${approverId})`,
      metadata: {
        initiator: initiatorId,
        approver: approverId,
        accounts_deleted: leaving.length
      }
    }
  };
}

/** Platform administrators without an organisation go to the one of the server, or to the oldest that is left. */
async function giveHome(client, people, erased) {
  const { rows } = await client.query(
    `SELECT id FROM organizations WHERE destroyed_at IS NULL ORDER BY id = '${DEFAULT_ORG}' DESC, created_at, id LIMIT 1`
  );
  let home = rows[0]?.id;
  let fresh = erased === DEFAULT_ORG;
  if (!home) {
    await client.query('DELETE FROM organizations WHERE id = $1', [DEFAULT_ORG]);
    await makeDefaultOrganization(client);
    home = DEFAULT_ORG;
    fresh = true;
  }
  for (const person of people) {
    await settle(client, person, home, person.seed);
    if (!fresh) continue;
    await client.query(
      `INSERT INTO memberships (id, user_id, organization_id, role)
       VALUES ('mem-' || substr(md5($1 || $2), 1, 12), $1, $2, 'owner') ON CONFLICT DO NOTHING`,
      [person.id, home]
    );
  }
}

/** What has to be done first. Answers the administrators who stay. */
async function readyForNetwork(client) {
  const { rows } = await client.query('SELECT on_since IS NOT NULL AS runs, ending FROM stand_in');
  if (rows[0]?.runs) {
    throw refusal('survival_mode_on', 'Survival mode is on, and its servers hold copies: switch it off first');
  }
  if (rows[0]?.ending) {
    throw refusal('survival_mode_ending', 'Survival mode is being switched off: wait until its judge has confirmed it');
  }
  const { rows: administrators } = await client.query(
    `SELECT id, username, status, role, organization_id, totp_secret, password_hash = 'SSO_MANAGED_ACCOUNT' AS no_password
       FROM users WHERE role = 'super-admin' ORDER BY id FOR UPDATE`
  );
  const shutOut = administrators.filter((one) => one.status === 'active' && one.no_password).map((one) => one.username);
  if (shutOut.length > 0) {
    throw refusal(
      'administrator_without_password',
      `These platform administrators sign in only through the shared sign-in, which goes too. Each needs a password here first: ${shutOut.join(', ')}`,
      { administrators: shutOut }
    );
  }
  return administrators;
}

/** Erases everything but what erasureTables.js says: the platform administrators, the log and what refuses old keys. */
async function eraseNetwork(client, afterCommit, { initiatorId, approverId }) {
  await client.query(`SET LOCAL lock_timeout = '${WAITS}'`);
  const all = [...ERASED, ...ERASED_LAST];
  // Nobody adds a row behind its back. Whoever only reads goes on.
  await client.query(`LOCK TABLE ${all.join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
  const administrators = await readyForNetwork(client);
  for (const one of administrators) one.seed = await seedOf(client, one);
  const { rows: organizations } = await client.query(
    'SELECT id, name FROM organizations WHERE destroyed_at IS NULL ORDER BY created_at, id'
  );
  const { rowCount: accounts } = await client.query("SELECT 1 FROM users WHERE role <> 'super-admin'");

  await client.query(`TRUNCATE ${HISTORIES.join(', ')}`);
  await client.query(
    `UPDATE preauth_keys SET revoked_at = COALESCE(revoked_at, NOW()), organization_id = NULL, owner_id = $1
      WHERE id = 'pak_bootstrap_admin'`,
    [approverId]
  );
  const everyOne = (await client.query('SELECT id FROM organizations')).rows.map((row) => row.id);
  await emptyOrganizations(client, everyOne, { actorId: approverId, reason: 'global_shredded' });
  // The accounts before what they leave behind when they go.
  await client.query(`DELETE FROM users WHERE ${STAYS.users.gone}`);
  for (const table of all) {
    if (!STAYS[table]) await client.query(`DELETE FROM ${table}`);
    else if (STAYS[table].gone) await client.query(`DELETE FROM ${table} WHERE ${STAYS[table].gone}`);
  }
  await client.query('UPDATE nuke_authorizations SET initiator_comment = NULL, approver_comment = NULL');

  await makeDefaultOrganization(client);
  await giveHome(client, administrators, DEFAULT_ORG);
  await client.query(
    `UPDATE users SET console_auth_epoch = console_auth_epoch + 1, oidc_sub = NULL, oidc_idp_id = NULL, oidc_refresh_token = NULL,
            oidc_linked_at = NULL, oidc_role_before = NULL, provider_refused_at = NULL, authenticator_reset_by = NULL,
            removed_from_organization_id = NULL, blocked_in_organization_id = NULL, blocked_by_role = NULL`
  );
  await AclEngine.bumpEpoch('routes', client);
  await AclEngine.bumpEpoch('acl', client);
  afterCommit.push(() => AclEngine.bumpNetmap());
  afterCommit.push(() => clearValkey());
  return {
    deleted: accounts,
    kept: administrators.length,
    event: {
      eventType: 'GLOBAL_CRYPTO_SHREDDED',
      organizationId: null,
      severity: 'critical',
      actorUserId: approverId,
      targetId: 'global',
      targetType: 'global',
      message: `All data of the network erased with dual authorization (${initiatorId} + ${approverId})`,
      metadata: {
        initiator: initiatorId,
        approver: approverId,
        organizations,
        accounts_deleted: accounts
      }
    }
  };
}

module.exports = { eraseNetwork, eraseOrganization, makeDefaultOrganization };
