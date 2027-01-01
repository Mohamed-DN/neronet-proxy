/**
 * What a change of somebody's role opens and closes (ADR 0106). Two groups of every organisation follow the roles, so a
 * change of a role is a change of every service and rule that uses them.
 *
 *   Giving     a higher role, a new member, back from a block: what it opens is named to whoever does it before it is done,
 *              and the policy tests may refuse it, as for every other change that opens something.
 *   Taking     is never refused: a test that has to reach something would otherwise keep a bad administrator in place. A test
 *              that fails afterwards is told in the log and by an alert.
 *   Nobody at  the shared sign-in and an invitation: where a test would fail the person comes in without the higher role, and
 *   the page   the administrators are told.
 *
 * Lock order: the policy lock first (`locked`), then the rows of people and memberships. Whoever only takes needs none.
 */

'use strict';

const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const AclPolicyGuard = require('./AclPolicyGuard');
const { usesOf } = require('./AccessGroups');
const { NONE } = require('./HiddenGroups');
const { logAuditEvent } = require('../utils/audit');

const RUN = ['owner', 'admin'];
const followedBy = (role) => (RUN.includes(role) ? ['users', 'admins'] : ['users']);
/** Whether a role opens what another, or none, does not. */
const givesMore = (before, after) => !before || (RUN.includes(after) && !RUN.includes(before));

const locked = (work) => AclPolicyGuard.withPolicyLock(work);

/** The groups of an organisation a person is in now, as this transaction sees it. */
async function groupsOf(client, organizationId, userId) {
  const { rows } = await client.query(
    `SELECT DISTINCT e.group_id FROM access_group_everybody e JOIN access_groups g ON g.id = e.group_id
      WHERE e.user_id = $1 AND g.organization_id = $2`,
    [userId, organizationId]
  );
  return rows.map((r) => r.group_id);
}

/** The services and the rules that use any of these groups. Something the caller may not know of is only said to be there. */
async function usedBy(client, organizationId, groupIds, sight) {
  const all = { services: new Map(), rules: new Map(), unseen: false };
  if (groupIds.length > 0) {
    const uses = await usesOf(client, organizationId, groupIds, sight);
    for (const one of groupIds.map(uses)) {
      one.services.forEach((s) => all.services.set(s.id, s));
      one.rules
        .filter((r) => r.enabled)
        .forEach(({ id, description, action }) => all.rules.set(id, { id, description, action }));
      all.unseen ||= one.unseen;
    }
  }
  return { services: [...all.services.values()], rules: [...all.rules.values()], unseen: all.unseen };
}

const isEmpty = ({ services, rules, unseen }) => services.length + rules.length === 0 && !unseen;

/** What a change opens and closes, with a mark of exactly that: whoever agrees sends it back. */
function shownAs(opens, closes) {
  const idsOf = ({ services, rules, unseen }) => [
    services.map((s) => s.id).sort(),
    rules.map((r) => r.id).sort(),
    unseen
  ];
  const mark = crypto
    .createHash('sha256')
    .update(JSON.stringify([idsOf(opens), idsOf(closes)]))
    .digest('hex')
    .slice(0, 32);
  return { opens, closes, mark };
}

/** Refuses until the caller has agreed to what stands there now. */
function requireAgreed(access, agreed) {
  if (agreed === access.mark || (agreed === undefined && isEmpty(access.opens) && isEmpty(access.closes))) return;
  throw Object.assign(new Error('this changes what the person can open: confirm it'), {
    status: 409,
    code: 'access_changes',
    access
  });
}

/** For the log, whose readers may not know of a hidden place: ids, and nothing where something is hidden. */
const forTheLog = ({ services, rules }) => ({ services: services.map((s) => s.id), rules: rules.map((r) => r.id) });

async function failing(client, organizationId) {
  const { rowCount } = await client.query('SELECT 1 FROM acl_policy_tests WHERE organization_id = $1 LIMIT 1', [
    organizationId
  ]);
  if (rowCount === 0) return [];
  const { rows } = await client.query('SELECT default_policy FROM organizations WHERE id = $1', [organizationId]);
  return AclPolicyGuard.failingTests({ organizationId, defaultPolicy: rows[0]?.default_policy || 'deny', client });
}

/**
 * Does `work`, which changes the role or the standing of a person, inside the caller's transaction, and says what that did
 * to their groups: { result, logged, broken }. What it opens may be refused, by the caller who has not agreed yet (with
 * `asks`) or by a policy test. `broken` are the tests that what it closed made fail, for `tellBroken` after the commit.
 */
async function changing(client, { organizationId, userId, asks, agreed, sight = NONE }, work) {
  const before = await groupsOf(client, organizationId, userId);
  const failed = new Set((await failing(client, organizationId)).map((f) => f.test_id));
  const result = await work();
  const after = await groupsOf(client, organizationId, userId);
  const gained = after.filter((id) => !before.includes(id));
  const lost = before.filter((id) => !after.includes(id));
  const both = async (eyes) => [
    await usedBy(client, organizationId, gained, eyes),
    await usedBy(client, organizationId, lost, eyes)
  ];
  const moved = gained.length + lost.length > 0;
  const fresh = moved ? (await failing(client, organizationId)).filter((f) => !failed.has(f.test_id)) : [];
  if (gained.length > 0 && fresh.length > 0) throw AclPolicyGuard.refusal(fresh);
  if (asks) requireAgreed(shownAs(...(await both(sight))), agreed);
  const [opens, closes] = (await both(NONE)).map(forTheLog);
  const some = opens.services.length + opens.rules.length + closes.services.length + closes.rules.length > 0;
  return { result, ...(some && { logged: { opens, closes } }), broken: fresh };
}

/** The same before there is anybody: what a role would open to a new member. */
async function askForRole(organizationId, role, { agreed, sight }) {
  const pool = getPgPool();
  const { rows } = await pool.query('SELECT id FROM access_groups WHERE organization_id = $1 AND follows = ANY($2)', [
    organizationId,
    followedBy(role)
  ]);
  const opens = await usedBy(
    pool,
    organizationId,
    rows.map((g) => g.id),
    sight
  );
  requireAgreed(shownAs(opens, { services: [], rules: [], unseen: false }), agreed);
}

/** `work`, or where a policy test refuses it everything back as it was and `otherwise`. */
async function unlessRefused(client, work, otherwise) {
  await client.query('SAVEPOINT before_role');
  try {
    return await work();
  } catch (err) {
    if (!err.failures) throw err;
    await client.query('ROLLBACK TO SAVEPOINT before_role');
    return otherwise(err.failures);
  }
}

/** Once a day for the same thing: a renewal of a sign-in asks for the same role every few minutes. */
const say = async (organizationId, { eventType, userId, message, metadata }) => {
  const { rowCount } = await getPgPool().query(
    `SELECT 1 FROM audit_events WHERE event_type = $3 AND organization_id = $1 AND message = $2
        AND created_at > NOW() - INTERVAL '1 day' LIMIT 1`,
    [organizationId, message, eventType]
  );
  if (rowCount > 0) return;
  logAuditEvent({
    eventType,
    organizationId,
    severity: 'warn',
    targetId: userId,
    targetType: 'user',
    message,
    metadata
  });
};

/** The tests a reader of the log may know of. That there are others is not said. */
const toldOf = async (failures) => (await AclPolicyGuard.seenBy(failures, NONE)).map((f) => f.test_id);

/** A change that took something away made tests fail. `name` is for an account that is gone with it. */
async function tellBroken(organizationId, userId, broken = [], name = null) {
  const tests = await toldOf(broken);
  if (tests.length === 0) return;
  await say(organizationId, {
    eventType: 'ACCESS_TESTS_FAILED',
    userId,
    message: `Policy tests fail since the role or the standing of ${name ?? (await nameOf(userId))} changed`,
    metadata: { tests }
  });
}

/** Nobody was at the page, so the administrators hear why somebody has a lower role than was meant, or none. */
async function tellNotGiven(organizationId, { userId = null, username, role, failures }) {
  const tests = await toldOf(failures);
  await say(organizationId, {
    eventType: 'ROLE_NOT_GIVEN',
    userId,
    message:
      `${username} did not get the role ${role}: ` +
      (tests.length > 0 ? 'policy tests would fail' : 'an owner has to look at it'),
    metadata: { role, ...(tests.length > 0 && { tests }) }
  });
}

async function nameOf(userId) {
  const { rows } = await getPgPool().query('SELECT username FROM users WHERE id = $1', [userId]);
  return rows[0]?.username ?? userId;
}

/**
 * Makes a new account a member where nobody is at the page: with this role, or as an ordinary member where a policy test
 * refuses what the role opens. `tell` is for after the commit. Where even that is refused it throws an error whose
 * `notLetIn` tells the administrators, for after the rollback.
 */
async function comeIn(client, { organizationId, userId, username, role }) {
  const as = async (given) => {
    await changing(client, { organizationId, userId }, () =>
      client.query('INSERT INTO memberships (id, user_id, organization_id, role) VALUES ($1, $2, $3, $4)', [
        `mem-${crypto.randomBytes(8).toString('hex')}`,
        userId,
        organizationId,
        given
      ])
    );
    return given;
  };
  let refused = null;
  const tell = async () => refused && tellNotGiven(organizationId, { userId, username, role, failures: refused });
  const nobody = (failures) => {
    throw Object.assign(new Error('the policy tests let nobody in'), {
      notLetIn: () => tellNotGiven(organizationId, { username, role: 'member', failures })
    });
  };
  const given = await unlessRefused(
    client,
    () => as(role),
    (failures) => {
      refused = failures;
      return RUN.includes(role) ? unlessRefused(client, () => as('member'), nobody) : nobody(failures);
    }
  );
  return { role: given, tell };
}

/** Answers a refusal of `changing`. False when the error is another one. */
async function answer(err, sight, res) {
  if (err.access) {
    res.status(409).json({ error: err.message, code: err.code, access: err.access });
    return true;
  }
  if (!err.failures) return false;
  const failures = await AclPolicyGuard.seenBy(err.failures, sight).catch(() => []);
  res.status(409).json({ error: 'policy_tests_failed', code: 'policy_tests_failed', failures });
  return true;
}

module.exports = {
  givesMore,
  locked,
  changing,
  askForRole,
  comeIn,
  unlessRefused,
  tellBroken,
  tellNotGiven,
  answer
};
