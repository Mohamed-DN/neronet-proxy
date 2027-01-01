/**
 * Groups that are filled from NeroID, the shared sign-in (ADR 0089). An administrator ties a group here to one there.
 *
 *   In    only by a checked id_token, at the sign-in and at each renewal (hear).
 *   Out   by that too, and by asking every five minutes who of the people we know is still in (ask). The answer to a
 *         question can only take away, so a wrong one closes and never opens.
 *
 * What was said later wins, by the provider's own clock. A day without an answer closes these groups until the next one
 * (the view access_group_everybody). It gives nobody a role.
 */

'use strict';

const { getPgPool, isPostgres } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const logger = require('../utils/logger');
const Protocol = require('./OidcProtocol');
const { shown } = require('../utils/products');

const PREFIX = 'nero_neronet_open_';
const ASK_MINUTES = 5;
/** An answer made longer ago than this, or later than now by more than a clock may be wrong, is none. */
const ANSWER_SECONDS = 120;
// An answer names every person once more for each group, and has to stay under what OidcProtocol reads of one.
const MOST_PEOPLE = 1000;
const MOST_GROUPS = 5;

/**
 * A machine may start with a clock that is ahead. What was written then lies in the future once the clock is right, and does
 * not count any more. The view access_group_everybody says the same.
 */
const AHEAD = `INTERVAL '${ANSWER_SECONDS} seconds'`;
const answeredWithin = (hours) =>
  `COALESCE(groups_answered_at BETWEEN NOW() - INTERVAL '${hours} hours' AND NOW() + ${AHEAD}, FALSE)`;
const isAhead = (saidAt) => `to_timestamp(${saidAt}) > NOW() + ${AHEAD}`;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const partsOf = (all, size) =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, i) => all.slice(i * size, (i + 1) * size));
const hostOf = (config) => new URL(config.issuer_url).hostname;
/** What a group there is called here: without what is the same in all of them. */
const shortName = (full) => full.slice(PREFIX.length).split('@')[0];

function note(organizationId, { group, name, person }, inside) {
  logAuditEvent({
    eventType: inside ? 'ACCESS_GROUP_MEMBERS_ADDED' : 'ACCESS_GROUP_MEMBER_REMOVED',
    organizationId,
    severity: 'warn',
    targetId: group,
    targetType: 'access_group',
    message: `NeroID ${inside ? `put ${person} in` : `took ${person} out of`} the group ${name}`
  });
}

/**
 * What a checked id_token says of its person, inside the caller's transaction that has locked the account. Returns what
 * changed, for tell() after the commit.
 */
async function hear(client, config, user, claims) {
  if (!config.strict) return [];
  const { rows: groups } = await client.query(
    `SELECT g.id, g.name, g.provider_group, p.inside FROM access_groups g
       LEFT JOIN provider_group_people p ON p.group_id = g.id AND p.user_id = $2
      WHERE g.organization_id = $1 AND g.provider_group IS NOT NULL ORDER BY g.id`,
    [config.organization_id, user.id]
  );
  const named = new Set(Array.isArray(claims.groups) ? claims.groups : []);
  const changed = [];
  for (const group of groups) {
    const inside = named.has(group.provider_group);
    if (!inside && group.inside === null) continue;
    // A yes has to be later than all that was said before: than the last answer to a question, and than the last no.
    const { rowCount } = await client.query(
      `INSERT INTO provider_group_people AS p (group_id, user_id, config_id, inside, said_at)
       SELECT $1, $2, c.id, $4, $5 FROM organization_oidc_configs c
        WHERE c.id = $3 AND c.enabled AND (NOT $4 OR $5 > COALESCE(c.groups_said_at, 0) OR ${isAhead('c.groups_said_at')})
       ON CONFLICT (group_id, user_id) DO UPDATE SET config_id = $3, inside = $4, said_at = $5
        WHERE $5 > p.said_at OR ($5 = p.said_at AND NOT $4) OR ${isAhead('p.said_at')}`,
      [group.id, user.id, config.id, inside, Math.floor(claims.iat)]
    );
    if (rowCount > 0 && inside !== Boolean(group.inside)) {
      changed.push({ group: group.id, name: group.name, person: user.username, inside });
    }
  }
  return changed;
}

const tell = (config, changed) => changed.forEach((one) => note(config.organization_id, one, one.inside));

/** What came back for a question, or an error: half an answer is none. */
function read({ status, body }, groups) {
  const lists = body && typeof body === 'object' && [body.active, ...groups.map((g) => body.in?.[g])];
  if (status !== 200 || !lists || !Number.isInteger(body.at) || !lists.every(Array.isArray)) {
    throw new Error(`no usable answer (${status})`);
  }
  if (Math.abs(Date.now() / 1000 - body.at) > ANSWER_SECONDS) throw new Error('the answer is too old');
  return { at: body.at, active: new Set(body.active), in: new Map(groups.map((g) => [g, body.in[g]])) };
}

/** Takes away what one answer no longer says. */
async function takeAway(config, groups, people, answer) {
  const subs = people.map((p) => p.oidc_sub);
  const gone = [];
  for (const group of groups) {
    const still = answer.in.get(group.provider_group);
    const { rows } = await getPgPool().query(
      `UPDATE provider_group_people p SET inside = FALSE, said_at = $4 FROM users u
        WHERE u.id = p.user_id AND p.group_id = $1 AND p.config_id = $2 AND p.inside AND (p.said_at <= $4 OR ${isAhead('p.said_at')})
          AND u.oidc_sub = ANY($3) AND NOT u.oidc_sub = ANY($5) RETURNING u.username`,
      [group.id, config.id, subs, answer.at, still.filter((sub) => typeof sub === 'string')]
    );
    gone.push(...rows.map((r) => ({ group: group.id, name: group.name, person: r.username, inside: false })));
  }
  tell(config, gone);
  // A person who may not sign in there does not get in with the password they have here either (migration 138).
  await getPgPool().query(
    `UPDATE users u SET provider_refused_at = NOW() WHERE oidc_idp_id = $1 AND oidc_sub = ANY($2) AND provider_refused_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM provider_sign_ins s WHERE s.user_id = u.id AND s.confirmed_at BETWEEN to_timestamp($3) AND NOW() + ${AHEAD})`,
    [config.id, subs.filter((sub) => !answer.active.has(sub)), answer.at]
  );
}

/** Asks NeroID who is still in. One server does it at a time, whichever comes first once five minutes are over. */
async function ask() {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `UPDATE organization_oidc_configs SET groups_asked_at = NOW()
      WHERE strict AND enabled AND (groups_asked_at IS NULL OR groups_asked_at < NOW() - $1 * INTERVAL '1 minute'
                                   OR groups_asked_at > NOW() + ${AHEAD})
      RETURNING id`,
    [ASK_MINUTES]
  );
  if (rows.length === 0) return;
  const Oidc = require('./OidcService');
  const config = await Oidc.getConfigById(rows[0].id);
  const { rows: groups } = await pool.query(
    'SELECT id, name, provider_group FROM access_groups WHERE organization_id = $1 AND provider_group IS NOT NULL ORDER BY id',
    [config.organization_id]
  );
  const { rows: people } = await pool.query(
    'SELECT id, oidc_sub FROM users WHERE oidc_idp_id = $1 AND oidc_sub IS NOT NULL ORDER BY id',
    [config.id]
  );
  try {
    let oldest = null;
    for (const some of partsOf(people, MOST_PEOPLE)) {
      for (const which of groups.length > 0 ? partsOf(groups, MOST_GROUPS) : [[]]) {
        const names = which.map((g) => g.provider_group);
        const got = await Protocol.askStill(config, { groups: names, subs: some.map((p) => p.oidc_sub) });
        if (Protocol.refusedClient(got)) {
          await Oidc.noteTrouble(config, 'client_refused');
          throw new Error('the client secret is refused');
        }
        const answer = read(got, names);
        await takeAway(config, which, some, answer);
        oldest = Math.min(oldest ?? answer.at, answer.at);
      }
    }
    // With nobody to ask about, nothing can be out of date.
    await pool.query(
      `UPDATE organization_oidc_configs SET groups_answered_at = NOW(), 
              groups_said_at = CASE WHEN ${isAhead('groups_said_at')} THEN $2 ELSE GREATEST(groups_said_at, $2) END
        WHERE id = $1 AND enabled`,
      [config.id, oldest]
    );
  } catch (err) {
    // A NeroID that was never told of such a group does not know the question: that is news only once a group is tied.
    logger[groups.length > 0 ? 'warn' : 'debug'](`NeroID did not say who is still in its groups: ${err.message}`);
  }
}

/** The day without an answer is over, or an answer came after it: the nodes hear of it. */
async function settle() {
  await require('./OidcService').inTransaction(async (client) => {
    const { rowCount } = await client.query(
      `UPDATE organization_oidc_configs c SET groups_count = now.count
         FROM (SELECT id, enabled AND strict AND ${answeredWithin(24)} AS count
                 FROM organization_oidc_configs) now
        WHERE now.id = c.id AND c.groups_count <> now.count`
    );
    if (rowCount > 0) await require('./AclEngine').bumpEpoch('acl', client);
  });
}

async function sweep() {
  await ask();
  await settle();
}

let timer = null;
function startSweeper(intervalMs = 60_000) {
  if (timer || !isPostgres()) return;
  let running = false;
  const once = async () => {
    if (running) return;
    running = true;
    await sweep().catch((err) => logger.warn(`[GROUPS] ${err.message}`));
    running = false;
  };
  timer = setInterval(once, intervalMs);
  timer.unref();
  once();
}

// --- Tying a group, for whoever may change the connection ----------------------------

/** Ties an empty group to one of NeroID, by the name behind the prefix, or with null lets it go, empty again. */
async function tie(organizationId, groupId, name) {
  // As NeroID names its programs: a group with any other name cannot come to be there.
  if (name !== null && !/^[a-z][a-z0-9]{1,30}$/.test(name)) {
    throw refuse(400, 'invalid_provider_group', '2 to 31 small letters and digits, a letter first');
  }
  return require('./ServiceAccess').change(organizationId, async (client) => {
    const group = await require('./AccessGroups').requireGroup(client, organizationId, groupId);
    require('./AccessGroups').refuseFollowing(group);
    if (name === null) {
      await client.query('DELETE FROM provider_group_people WHERE group_id = $1', [groupId]);
      // Whatever a release that does not know of the tie may have put in.
      await client.query('DELETE FROM access_group_members WHERE group_id = $1', [groupId]);
      await client.query('UPDATE access_groups SET provider_group = NULL, updated_at = NOW() WHERE id = $1', [groupId]);
      return { group, before: group.provider_group };
    }
    if (group.provider_group)
      throw refuse(409, 'group_from_provider', shown('the group is filled from NeroID already'));
    const { rows } = await client.query(
      'SELECT * FROM organization_oidc_configs WHERE strict AND enabled AND organization_id = $1 FOR UPDATE',
      [organizationId]
    );
    if (rows.length === 0) throw refuse(409, 'not_enabled', shown('NeroID is not connected to this organisation'));
    const full = `${PREFIX}${name}@${hostOf(rows[0])}`;
    const { rows: state } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM access_group_members WHERE group_id = $1) AS people,
              EXISTS (SELECT 1 FROM acl_rules WHERE action = 'DROP' AND $1 IN (source_group_id, destination_group_id)) AS blocks,
              EXISTS (SELECT 1 FROM access_groups WHERE organization_id = $2 AND provider_group = $3) AS taken,
              EXISTS (SELECT 1 FROM access_groups WHERE organization_id = $2 AND provider_group IS NOT NULL) AS others`,
      [groupId, organizationId, full]
    );
    if (state[0].people) throw refuse(409, 'group_not_empty', 'take everybody out first');
    if (state[0].blocks) throw refuse(409, 'provider_group_blocks', 'a rule that blocks uses the group');
    if (state[0].taken) throw refuse(409, 'provider_group_taken', 'another group is filled from that one');
    await client.query('UPDATE access_groups SET provider_group = $2, updated_at = NOW() WHERE id = $1', [
      groupId,
      full
    ]);
    // The first one starts its day now, and is asked about at the next look.
    if (!state[0].others) {
      await client.query(
        'UPDATE organization_oidc_configs SET groups_answered_at = NOW(), groups_asked_at = NULL WHERE id = $1',
        [rows[0].id]
      );
    }
    return { group, after: full };
  });
}

/** For the page of the groups: what each is filled from, and whether NeroID answered of late. */
async function stateOf(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT issuer_url, enabled, groups_answered_at,
            ${answeredWithin(1)} AS answers, ${answeredWithin(24)} AS counts
       FROM organization_oidc_configs WHERE strict AND organization_id = $1`,
    [organizationId]
  );
  const config = rows[0];
  return (full) => {
    if (!full) return undefined;
    const state = !config?.enabled ? 'off' : !config.counts ? 'closed' : !config.answers ? 'silent' : 'fine';
    return { name: shortName(full), full_name: full, state, answered_at: config?.groups_answered_at ?? null };
  };
}

/** A key or a role taken away would open what such a rule keeps shut. */
async function refuseBlocking(client, action, groupIds) {
  const ids = groupIds.filter(Boolean);
  if (action !== 'DROP' || ids.length === 0) return;
  const { rows } = await (client || getPgPool()).query(
    'SELECT provider_group, follows FROM access_groups WHERE id = ANY($1)',
    [ids]
  );
  if (rows.some((g) => g.follows)) {
    throw refuse(409, 'role_group_blocks', 'a group that follows a role cannot stand in a rule that blocks');
  }
  if (rows.some((g) => g.provider_group)) {
    throw refuse(409, 'provider_group_blocks', shown('a group filled from NeroID cannot stand in a rule that blocks'));
  }
}

module.exports = { PREFIX, hear, tell, ask, settle, sweep, startSweeper, tie, stateOf, refuseBlocking };
