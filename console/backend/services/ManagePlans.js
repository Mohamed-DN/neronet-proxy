/**
 * Changes that a program prepared with a key (ADR 0108). A key never opens anything: it writes down a list, an
 * administrator reads what the server says that list does, and one press does all of it or nothing. At once goes only the
 * taking away of an access, a few a day, and none of somebody who runs the organisation.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const AclPolicyGuard = require('./AclPolicyGuard');
const EnrollmentService = require('./EnrollmentService');
const ManageKeys = require('./ManageKeys');
const ServiceAccess = require('./ServiceAccess');
const StandInState = require('./StandInState');
const { NONE } = require('./HiddenGroups');
const { STEPS } = require('./manageSteps');
const { bad, grantsOf, requireZones } = require('./serviceFields');
const { recordAuditEvent, forwardAuditEvent } = require('../utils/audit');

const MAX_STEPS = 20;
const MAX_WAITING = 20;
const MAX_A_DAY = 100;
const MAX_TAKEN_A_DAY = 10;
const WAITS_HOURS = 24;
const KEPT_DAYS = 30;

const refuse = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

/** The same text for the same content, in whatever order the database gives the keys back. */
const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(byKey)) : v
  );
const byKey = ([a], [b]) => (a < b ? -1 : 1);
const markOf = (value) => crypto.createHash('sha256').update(canonical(value)).digest('hex');

/** While a stand-in may be in command, or what it closed is unread, nothing is changed for a program. */
async function requireInCommand() {
  if (StandInState.mayBeElsewhere(await StandInState.read())) {
    throw refuse(409, 'stand_in_waits', 'survival mode is at work: nothing is changed through a key until it is over');
  }
}

/** The steps as they will be done, each checked as the console checks it, and for areas this key was made for. */
async function stepsOf(key, asked) {
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_STEPS) {
    throw bad(`steps must be a list of 1 to ${MAX_STEPS}`);
  }
  const steps = asked.map((step, at) => {
    try {
      const known = step && typeof step === 'object' && Object.hasOwn(STEPS, String(step.do)) ? STEPS[step.do] : null;
      if (!known) throw bad(`do must be one of ${Object.keys(STEPS).join(', ')}`);
      if (key.can[known.area] !== 'write') {
        throw refuse(403, 'not_for_this_key', `this key was not made for changes of ${known.area}`);
      }
      return known.read(step);
    } catch (err) {
      throw Object.assign(err, { step: at });
    }
  });
  await requireZones(steps.flatMap((step) => (step.access ? grantsOf(step.access) : [])).map((one) => one.hours));
  return steps;
}

/**
 * Does the steps inside the transaction it is called in. `free`: all of it may be done without asking anybody.
 */
async function run(client, organizationId, steps, actorId) {
  const actor = { actorId, sight: NONE };
  const all = [];
  for (const [at, step] of steps.entries()) {
    try {
      const { shown, ...rest } = await STEPS[step.do].run(client, organizationId, step, actor);
      all.push({ shown: { do: step.do, ...shown }, ...rest });
    } catch (err) {
      throw err.status ? Object.assign(err, { step: at }) : err;
    }
  }
  const shown = all.map((one) => one.shown);
  return { shown, mark: markOf(shown), free: all.every((one) => one.free), done: all.map((one) => one.done), all };
}

/** What a program hears of a list. What somebody else did to the network since is not its business. */
const told = ({ id, act_id, state, at_once, created_at, ends_at, decided_at, shown, result }) => ({
  id,
  act_id,
  state: state === 'waiting' && ends_at <= new Date() ? 'expired' : state,
  ...(at_once && { at_once }),
  created_at,
  ...(state === 'waiting' ? { ends_at } : { decided_at }),
  steps: shown,
  ...(result && { result })
});

const find = async (key, where, value, client = getPgPool()) =>
  (await client.query(`SELECT * FROM manage_plans WHERE key_id = $1 AND ${where} = $2`, [key.id, value])).rows[0];

/** The records of a list that was done, in its transaction. The last thing in it, for the lock of the log. */
async function recordAll(client, { plan, key, actor, all, event, ipAddress }) {
  const through = { key: key.name, key_id: key.id, plan_id: plan.id };
  const records = [event, ...all.map((one) => one.audit)];
  const written = [];
  for (const { metadata, message, ...one } of records) {
    written.push(
      await recordAuditEvent(client, {
        organizationId: key.organization_id,
        severity: 'warn',
        actorUserId: actor.id,
        actorUsername: actor.username,
        message: `${message} (management API key ${key.name})`,
        metadata: { ...metadata, ...through },
        ipAddress,
        ...one
      })
    );
  }
  return written;
}

const aboutKey = (key) => ({ targetId: key.id, targetType: 'manage_key' });

async function requireRoom(client, key, count) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('manage-plans'), hashtext($1))", [key.id]);
  const { rows } = await client.query(
    `SELECT COUNT(*) FILTER (WHERE state = 'waiting' AND ends_at > NOW())::int AS waiting,
            COALESCE(SUM(changes) FILTER (WHERE created_at > NOW() - INTERVAL '1 day'), 0)::int AS today
       FROM manage_plans WHERE key_id = $1`,
    [key.id]
  );
  if (rows[0].waiting >= MAX_WAITING) throw refuse(429, 'too_many_waiting', `at most ${MAX_WAITING} lists may wait`);
  if (rows[0].today + count > MAX_A_DAY) throw refuse(429, 'too_many_today', `at most ${MAX_A_DAY} changes in a day`);
}

async function insert(client, key, { actId, same, steps, shown, mark, atOnce = false, result = null }) {
  const { rows } = await client.query(
    `INSERT INTO manage_plans (id, key_id, organization_id, act_id, same, steps, changes, shown, mark, at_once, state,
                               decided_at, result, ends_at)
     SELECT $1, k.id, k.organization_id, $3, $4, $5, $6, $7, $8, $9::boolean, CASE WHEN $9 THEN 'applied' ELSE 'waiting' END,
            CASE WHEN $9 THEN NOW() END, $10, NOW() + INTERVAL '${WAITS_HOURS} hours'
       FROM manage_keys k WHERE k.id = $2 AND ${ManageKeys.WORKS} AND runs_organisation(k.created_by, k.organization_id)
     RETURNING *`,
    [
      `mgp-${crypto.randomUUID()}`,
      key.id,
      actId,
      same,
      JSON.stringify(steps),
      steps.length,
      JSON.stringify(shown),
      mark,
      atOnce,
      result && JSON.stringify(result)
    ]
  );
  // It ended while the list was looked at.
  if (!rows[0]) throw refuse(401, 'key_refused', 'this key does not work');
  return rows[0];
}

/**
 * Takes a list from a program. Answers what it would do; with `dryRun` nothing else happens. An act that is there already
 * is answered as it stands, so that a program that lost the answer can ask again.
 */
async function prepare(key, { act_id: actId, steps: asked, dry_run: dryRun = false, ...other }, { ipAddress } = {}) {
  if (Object.keys(other).length > 0) throw bad('only act_id, steps and dry_run are taken');
  if (typeof actId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(actId)) {
    throw bad('act_id must be 16 to 64 letters, digits, - or _');
  }
  if (typeof dryRun !== 'boolean') throw bad('dry_run must be true or false');
  const steps = await stepsOf(key, asked);
  const same = markOf(steps);
  const known = async () => {
    const plan = await find(key, 'act_id', actId);
    if (plan && plan.same !== same) throw refuse(409, 'act_used', 'this act_id stands for other changes');
    return plan && told(plan);
  };
  const before = await known();
  if (before) return before;
  await requireInCommand();
  const organizationId = key.organization_id;
  const refused = await getPgPool().query(
    `SELECT 1 FROM manage_plans WHERE organization_id = $1 AND same = $2 AND state = 'rejected'
        AND decided_at > NOW() - INTERVAL '1 day' LIMIT 1`,
    [organizationId, same]
  );
  if (refused.rowCount > 0) throw refuse(409, 'rejected_today', 'these changes were rejected less than a day ago');

  const looked = await ServiceAccess.changeTogether(
    organizationId,
    (client) => run(client, organizationId, steps, key.created_by),
    { dry: true }
  );
  if (dryRun) return { state: 'dry_run', at_once: looked.free, steps: looked.shown };
  try {
    if (looked.free) {
      const plan = await atOnce(key, { actId, same, steps }, ipAddress);
      if (plan) return told(plan);
    }
    return told(
      await EnrollmentService.transaction(async (client) => {
        await requireRoom(client, key, steps.length);
        await client.query(
          `DELETE FROM manage_plans WHERE organization_id = $1 AND COALESCE(decided_at, ends_at) < NOW() - INTERVAL '${KEPT_DAYS} days'`,
          [organizationId]
        );
        return insert(client, key, { actId, same, steps, ...looked });
      })
    );
  } catch (err) {
    // The same act arrived twice at once.
    if (err.code === '23505') return known();
    throw err;
  }
}

/** Takes accesses away without asking. Undefined where somebody has to be asked after all: enough was taken today. */
async function atOnce(key, { actId, same, steps }, ipAddress) {
  const organizationId = key.organization_id;
  const actor = { id: key.created_by, username: key.made_by };
  const enough = new Error('enough for today');
  let audits;
  const plan = await ServiceAccess.changeTogether(
    organizationId,
    async (client) => {
      await requireRoom(client, key, steps.length);
      const { rows } = await client.query(
        `SELECT COALESCE(SUM(changes), 0)::int AS n FROM manage_plans
          WHERE organization_id = $1 AND at_once AND created_at > NOW() - INTERVAL '1 day'`,
        [organizationId]
      );
      if (rows[0].n + steps.length > MAX_TAKEN_A_DAY) throw enough;
      const { shown, mark, free, done, all } = await run(client, organizationId, steps, key.created_by);
      if (!free) throw enough;
      return { all, row: await insert(client, key, { actId, same, steps, shown, mark, atOnce: true, result: done }) };
    },
    {
      last: async (client, { all, row }) => {
        audits = await recordAll(client, {
          plan: row,
          key,
          actor,
          all,
          ipAddress,
          event: {
            eventType: 'MANAGE_PLAN_AT_ONCE',
            ...aboutKey(key),
            message: `${steps.length} accesses taken away at once`,
            metadata: {}
          }
        });
      }
    }
  ).catch((err) => {
    if (err === enough) return null;
    throw err;
  });
  audits?.forEach(forwardAuditEvent);
  return plan?.row;
}

/** A list of this key, for the program that sent it. */
async function state(key, id) {
  const plan = await find(key, 'id', id);
  if (!plan) throw refuse(404, 'no_such_plan', 'no such list of changes');
  return told(plan);
}

const WAITING = `p.state = 'waiting' AND p.ends_at > NOW() AND ${ManageKeys.WORKS} AND runs_organisation(k.created_by, k.organization_id)`;

/** What waits for a yes, for the page. */
async function waiting(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT p.id, p.shown AS steps, p.mark, p.created_at, p.ends_at, k.id AS key_id, k.name AS key_name, u.username AS made_by
       FROM manage_plans p JOIN manage_keys k ON k.id = p.key_id LEFT JOIN users u ON u.id = k.created_by
      WHERE p.organization_id = $1 AND ${WAITING} ORDER BY p.created_at, p.id`,
    [organizationId]
  );
  return rows.map(({ key_id: id, key_name: name, made_by, ...plan }) => ({ ...plan, key: { id, name, made_by } }));
}

async function locked(client, organizationId, id) {
  const { rows } = await client.query(
    `SELECT p.*, k.name AS key_name FROM manage_plans p JOIN manage_keys k ON k.id = p.key_id
      WHERE p.id = $1 AND p.organization_id = $2 AND ${WAITING} FOR UPDATE OF p, k`,
    [id, organizationId]
  );
  if (!rows[0]) throw refuse(404, 'no_such_plan', 'this does not wait any more');
  const { key_name: name, ...plan } = rows[0];
  return { plan, key: { id: plan.key_id, name, organization_id: organizationId } };
}

/** Whether whoever approves runs the organisation now, held until the end as where a key is made. */
async function requireRuns(client, actor, organizationId) {
  await client.query('SELECT 1 FROM users WHERE id = $1 FOR SHARE', [actor.id]);
  const { rows } = await client.query('SELECT runs_organisation($1, $2) AS runs', [actor.id, organizationId]);
  if (!rows[0].runs) throw refuse(403, 'administrators_only', 'Only an owner or administrator can do this');
}

/**
 * Does a list that somebody read. `mark` is that of what their page showed. Everything is worked out again in this
 * transaction: where one thing is not as it was shown, nothing is done and the list is over, and the program has to
 * prepare it anew.
 */
async function approve(organizationId, id, mark, actor, { ipAddress } = {}) {
  await requireInCommand();
  let audits;
  const changed = (why) =>
    refuse(409, 'changed_meanwhile', 'something is not as it was shown any more: nothing was done', { why });
  try {
    const { done } = await ServiceAccess.changeTogether(
      organizationId,
      async (client) => {
        // People before keys, as whoever blocks somebody takes them.
        await requireRuns(client, actor, organizationId);
        const { plan, key } = await locked(client, organizationId, id);
        if (mark !== plan.mark || markOf(plan.shown) !== plan.mark) {
          throw refuse(409, 'not_what_was_shown', 'this is not what the page showed: open it again');
        }
        const now = await run(client, organizationId, plan.steps, actor.id).catch((err) => {
          throw err.status && err.status < 500 && !err.failures ? changed(err.code) : err;
        });
        if (now.mark !== plan.mark) throw changed('shown');
        await client.query(
          "UPDATE manage_plans SET state = 'applied', decided_at = NOW(), decided_by = $2, result = $3 WHERE id = $1",
          [id, actor.id, JSON.stringify(now.done)]
        );
        return { plan, key, ...now };
      },
      {
        last: async (client, { plan, key, all }) => {
          audits = await recordAll(client, {
            plan,
            key,
            actor,
            all,
            ipAddress,
            event: {
              eventType: 'MANAGE_PLAN_APPROVED',
              ...aboutKey(key),
              message: `${plan.changes} prepared changes approved by ${actor.username}`,
              metadata: {}
            }
          });
        }
      }
    );
    audits.forEach(forwardAuditEvent);
    return { applied: id, result: done };
  } catch (err) {
    if (err.code === 'changed_meanwhile') {
      await getPgPool().query(
        "UPDATE manage_plans SET state = 'changed', decided_at = NOW() WHERE id = $1 AND state = 'waiting'",
        [id]
      );
    }
    throw err;
  }
}

/** Says no: to this list, or with `revoke` to all that wait and to the key itself. */
async function reject(organizationId, id, actor, { revoke = false, ipAddress } = {}) {
  const audits = await EnrollmentService.transaction(async (client) => {
    const { plan, key } = await locked(client, organizationId, id);
    await client.query(
      "UPDATE manage_plans SET state = 'rejected', decided_at = NOW(), decided_by = $2 WHERE id = $1",
      [id, actor.id]
    );
    const ended = revoke ? await ManageKeys.endIn(client, organizationId, key.id, actor, ipAddress) : null;
    const event = {
      eventType: 'MANAGE_PLAN_REJECTED',
      ...aboutKey(key),
      message: `${plan.changes} prepared changes rejected by ${actor.username}`,
      metadata: {}
    };
    return [
      ...(ended ? [ended.audit] : []),
      ...(await recordAll(client, { plan, key, actor, all: [], event, ipAddress }))
    ];
  });
  audits.forEach(forwardAuditEvent);
}

/** A refusal as a program or a page reads it. A test about something hidden is not named to anybody here. */
async function refusalOf(err) {
  const more = { ...(err.step !== undefined && { step: err.step }), ...(err.why && { why: err.why }) };
  if (err.failures) {
    const failures = await AclPolicyGuard.seenBy(err.failures, NONE).catch(() => []);
    return { status: 409, body: { error: 'policy tests would fail', code: 'policy_tests_failed', failures } };
  }
  if (!err.status || !err.code) return null;
  return { status: err.status, body: { error: err.message, code: err.code, ...more } };
}

module.exports = { MAX_STEPS, approve, prepare, refusalOf, reject, state, waiting };
