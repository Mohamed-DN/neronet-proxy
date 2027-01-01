/**
 * What somebody who was blocked in survival mode made or received here meanwhile (ADR 0097). It stops with the block and
 * waits, one thing after the other, for the yes of an administrator of the platform. What cannot be stopped without opening
 * something else, or not at all, is listed as such.
 */
const { getPgPool } = require('../db/index');
const AclEngine = require('./AclEngine');
const { aboutHidden } = require('./AuditNames');
const { sightOf } = require('./HiddenGroups');
const DeviceAdmission = require('./DeviceAdmission');
const EnrollmentService = require('./EnrollmentService');
const RoleGroups = require('./RoleGroups');
const { forwardAuditEvent, recordAuditEvent } = require('../utils/audit');

/** What lets a device in, or lets it in again. */
const DEVICE_EVENTS = [
  'NODE_CREATE',
  'PROFILE_DEVICE_CREATED',
  'PASS_CREATED',
  'NODE_APPROVE',
  'NODE_LIFT_QUARANTINE',
  'NODE_KEY_EXPIRY_SET'
];
/** What makes an account, lets one in again, or gives somebody else its way in. */
const PERSON_EVENTS = ['USER_CREATE', 'ORG_MEMBER_ADD', 'ACCOUNT_UNBLOCK', 'USER_PASSWORD_CHANGE', 'AUTH_MFA_RESET'];
const ROLE_EVENT = 'ORG_MEMBER_ROLE_CHANGE';
/** Reading, signing in, what is held by itself, and what only its own person is told. */
const NOTHING_NEW =
  /^(AUTH_(?!PASSKEY_ADDED)|APP_TOKEN|VAULT_|USER_REVOKE|DURESS_|NODE_QUARANTINE|NODE_REVOKE|NODE_REJECT|STAND_IN_|INVITATION_|LINK_|CONNECT_KEY_|.*_(REJECTED|DENIED|REFUSED|ENDED|TAKEN_BACK)$)/;
const MOST_CHANGES = 200;
const MOST_ROUNDS = 20;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Everybody whose doing since then goes back to `userId`: whom they let in, and whom those let in. */
async function circleOf(client, userId, since) {
  const circle = new Set([userId]);
  for (let round = 0; round < MOST_ROUNDS; round++) {
    const { rows } = await client.query(
      `SELECT target_id AS id FROM audit_events
        WHERE created_at >= $2 AND actor_user_id = ANY($1::text[]) AND event_type = ANY($3::text[])
      UNION SELECT used_by FROM invitations WHERE created_by = ANY($1::text[]) AND used_at >= $2`,
      [[...circle], since, [...PERSON_EVENTS, ROLE_EVENT]]
    );
    const before = circle.size;
    for (const { id } of rows) if (id) circle.add(id);
    if (circle.size === before) break;
  }
  return [...circle];
}

/** What there is to stop, read before the block changes who owns what. */
async function find(client, entry, since) {
  if (entry.kind === 'device') return changesFrom(client, entry, since);
  const circle = await circleOf(client, entry.subject, since);
  const others = circle.filter((id) => id !== entry.subject);
  const all = async (text, values) => (await client.query(text, values)).rows;

  const devices = await all(
    `SELECT n.id AS target_id, n.name, n.organization_id, n.created_at AS made_at FROM nodes n
      WHERE n.admission_hold IS NULL
        AND ((n.created_at >= $2 AND (n.user_id = ANY($1::text[]) OR n.person_user_id = ANY($1::text[])))
          OR n.id IN (SELECT target_id FROM audit_events
                       WHERE created_at >= $2 AND actor_user_id = ANY($1::text[]) AND event_type = ANY($3::text[])))
      ORDER BY n.id`,
    [circle, since, DEVICE_EVENTS]
  );
  // Whose account they made or opened. Whoever only got another role keeps their account and loses the role.
  const people = await all(
    `SELECT u.id AS target_id, u.username AS name, u.organization_id, MAX(e.at) AS made_at
       FROM users u JOIN (
         SELECT target_id AS id, created_at AS at FROM audit_events
          WHERE created_at >= $3 AND actor_user_id = ANY($2::text[]) AND event_type = ANY($4::text[]) AND actor_user_id <> target_id
         UNION ALL SELECT used_by, used_at FROM invitations WHERE created_by = ANY($2::text[]) AND used_at >= $3) e ON e.id = u.id
      WHERE u.id = ANY($1::text[]) AND u.status = 'active' GROUP BY u.id ORDER BY u.id`,
    [others, circle, since, PERSON_EVENTS]
  );
  const roles = await all(
    `SELECT DISTINCT ON (m.id) m.id AS target_id, u.username AS name, m.organization_id, m.role, e.created_at AS made_at
       FROM memberships m JOIN users u ON u.id = m.user_id
       JOIN audit_events e ON e.target_id = m.user_id AND e.event_type = $4 AND e.created_at >= $3
        AND COALESCE(e.organization_id, 'org-default') = m.organization_id
        AND (e.actor_user_id = ANY($1::text[]) OR m.user_id = $2)
      WHERE m.role <> 'member' ORDER BY m.id, e.created_at DESC`,
    [circle, entry.subject, since, ROLE_EVENT]
  );
  const access = await all(
    `SELECT g.id AS target_id, s.name, s.organization_id, g.created_at AS made_at
       FROM service_grants g JOIN services s ON s.id = g.service_id
      WHERE g.created_at >= $2 AND (g.created_by = ANY($1::text[]) OR g.user_id = $3) ORDER BY g.id`,
    [circle, since, entry.subject]
  );
  const members = await all(
    `SELECT m.id AS target_id, g.name, g.organization_id, m.created_at AS made_at,
            NOT EXISTS (SELECT 1 FROM acl_rules r WHERE r.action <> 'ACCEPT' AND g.id IN (r.source_group_id, r.destination_group_id)) AS stoppable
       FROM access_group_members m JOIN access_groups g ON g.id = m.group_id
      WHERE m.created_at >= $2 AND (m.added_by = ANY($1::text[]) OR m.user_id = $3) ORDER BY m.id`,
    [circle, since, entry.subject]
  );
  // A rule that closes stays. So does the only one that opens, where without any everything would be open.
  const rules = await all(
    `SELECT r.id AS target_id, NULLIF(r.description, '') AS name, r.organization_id, r.created_at AS made_at,
            NOT (COALESCE(o.default_policy, 'deny') = 'open' AND NOT EXISTS (
              SELECT 1 FROM acl_rules other WHERE other.enabled AND other.action = 'ACCEPT' AND other.created_at < $2
                 AND COALESCE(other.organization_id, 'org-default') = COALESCE(r.organization_id, 'org-default'))) AS stoppable
       FROM acl_rules r LEFT JOIN organizations o ON o.id = COALESCE(r.organization_id, 'org-default')
      WHERE r.action = 'ACCEPT' AND r.enabled AND r.id IN (SELECT target_id FROM audit_events
              WHERE created_at >= $2 AND actor_user_id = ANY($1::text[]) AND event_type IN ('ACL_RULE_CREATED', 'ACL_RULE_UPDATED'))
      ORDER BY r.id`,
    [circle, since]
  );
  const relays = await all(
    `SELECT relay_id AS target_id, relay_id AS name, NULL AS organization_id, created_at AS made_at FROM transport_relays
      WHERE enabled AND created_by = ANY($1::text[]) AND created_at >= $2 ORDER BY relay_id`,
    [circle, since]
  );
  const found = [
    ...devices.map((t) => ({ kind: 'device', ...t })),
    ...people.map((t) => ({ kind: 'person', ...t })),
    ...roles.map(({ role, ...t }) => ({ kind: 'role', before: { role }, ...t })),
    ...access.map((t) => ({ kind: 'access', ...t })),
    ...members.map((t) => ({ kind: 'member', ...t })),
    ...rules.map((t) => ({ kind: 'rule', ...t })),
    ...relays.map((t) => ({ kind: 'relay', ...t }))
  ];
  const changes = await all(
    `SELECT id::text AS target_id, event_type AS name, organization_id, created_at AS made_at, target_id AS about
       FROM audit_events WHERE created_at >= $2 AND actor_user_id = ANY($1::text[]) ORDER BY id DESC LIMIT 1000`,
    [circle, since]
  );
  const named = new Set(found.map((t) => t.target_id));
  return [...found, ...asChanges(changes.filter((c) => !named.has(c.about)))];
}

const asChanges = (rows) =>
  rows
    .filter((c) => !NOTHING_NEW.test(c.name))
    .slice(0, MOST_CHANGES)
    .map(({ about, ...c }) => ({ kind: 'change', stoppable: false, before: { about }, ...c }));

/** What was changed from a device that was blocked alone: nobody is blocked for it, so it is only shown. */
async function changesFrom(client, entry, since) {
  const { publicKeyForms } = require('../utils/crypto');
  const { rows } = await client.query(
    `SELECT e.id::text AS target_id, e.event_type AS name, e.organization_id, e.created_at AS made_at, e.target_id AS about
       FROM audit_events e JOIN nodes n ON n.public_key = ANY($1::text[]) AND e.ip_address IN (n.overlay_ipv4, n.overlay_ipv6)
      WHERE e.created_at >= $2 ORDER BY e.id DESC LIMIT 1000`,
    [entry.keys.flatMap(publicKeyForms), since]
  );
  return asChanges(rows);
}

/** Takes a row away and keeps it to put it back. */
const setAside = (table) => async (client, thing) => {
  const { rows } = await client.query(`DELETE FROM ${table} t WHERE t.id = $1 RETURNING to_jsonb(t) AS before`, [
    thing.target_id
  ]);
  return rows[0] && { before: rows[0].before };
};
const putBack = (table) => async (client, thing) => {
  await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [
    JSON.stringify(thing.before)
  ]);
};

/** Gives a membership this role, and says what that did to the groups that follow it; null when there is none. */
async function withRole(client, id, role) {
  const { rows } = await client.query('SELECT user_id, organization_id FROM memberships WHERE id = $1', [id]);
  if (rows.length === 0) return null;
  const who = { organizationId: rows[0].organization_id, userId: rows[0].user_id };
  const { broken } = await RoleGroups.changing(client, who, () =>
    client.query('UPDATE memberships SET role = $2, updated_at = NOW() WHERE id = $1', [id, role])
  );
  return { ...who, broken };
}

/**
 * For each kind how it stops, answering what it takes to give it back or null when there was nothing to stop, and how it is
 * given back.
 */
const KINDS = {
  device: {
    async stop(client, thing, afterCommit) {
      const { rowCount } = await client.query(
        `UPDATE nodes SET admission_hold = 'pending_approval', admission_changed_by = 'survival mode',
                admission_changed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [thing.target_id]
      );
      afterCommit.push(() => require('./NodeLive').notifyNodeUpdated(thing.target_id));
      return rowCount > 0 && {};
    }
  },
  person: {
    async stop(client, thing, afterCommit) {
      const { rows } = await client.query('SELECT status FROM users WHERE id = $1 FOR UPDATE', [thing.target_id]);
      if (rows[0]?.status !== 'active') return null;
      // Somebody has to be left who can say yes.
      if (await lastWhoRuns(client, thing.target_id)) return { stopped: false };
      const by = { id: null, username: 'survival mode' };
      const { suspendWithClient } = require('./MemberStanding');
      await suspendWithClient(client, afterCommit, thing.target_id, by, 'suspended', { withoutHeir: true });
      await client.query('UPDATE users SET blocked_in_organization_id = NULL, blocked_by_role = NULL WHERE id = $1', [
        thing.target_id
      ]);
      return {};
    },
    giveBack: (client, thing, actor) =>
      require('./MemberStanding').backAgain(client, thing.target_id, { actor }, () =>
        client.query(
          `UPDATE users SET status = 'active', updated_at = NOW()
            WHERE id = $1 AND status = 'suspended' AND blocked_in_organization_id IS NULL`,
          [thing.target_id]
        )
      )
  },
  role: {
    async stop(client, thing, afterCommit) {
      const done = await withRole(client, thing.target_id, 'member');
      if (!done) return null;
      afterCommit.push(() => RoleGroups.tellBroken(done.organizationId, done.userId, done.broken));
      return { before: thing.before };
    },
    giveBack: (client, thing) => withRole(client, thing.target_id, thing.before.role)
  },
  access: { stop: setAside('service_grants'), giveBack: putBack('service_grants') },
  member: { stop: setAside('access_group_members'), giveBack: putBack('access_group_members') },
  rule: { stop: setAside('acl_rules'), giveBack: putBack('acl_rules') },
  relay: {
    async stop(client, thing) {
      const { rowCount } = await client.query('UPDATE transport_relays SET enabled = FALSE WHERE relay_id = $1', [
        thing.target_id
      ]);
      return rowCount > 0 && {};
    },
    giveBack: (client, thing) =>
      client.query('UPDATE transport_relays SET enabled = TRUE, updated_at = NOW() WHERE relay_id = $1', [
        thing.target_id
      ])
  }
};

async function lastWhoRuns(client, userId) {
  const { rows } = await client.query("SELECT id FROM users WHERE role = 'super-admin' AND status = 'active'");
  return rows.length === 1 && rows[0].id === userId;
}

/** Stops what was found, in the caller's transaction. Answers how much waits now. */
async function hold(client, afterCommit, { number, n }, things) {
  let waiting = 0;
  for (const thing of things) {
    let done = { stopped: false };
    if (thing.stoppable !== false) {
      done = await KINDS[thing.kind].stop(client, thing, afterCommit);
      if (!done) continue;
    }
    const { rowCount } = await client.query(
      `INSERT INTO stand_in_held (number, n, kind, target_id, organization_id, name, before, stopped, made_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (number, kind, target_id) DO NOTHING`,
      [
        number,
        n,
        thing.kind,
        thing.target_id,
        thing.organization_id,
        thing.name,
        JSON.stringify(done.before ?? thing.before ?? null),
        done.stopped !== false,
        thing.made_at
      ]
    );
    waiting += rowCount;
  }
  if (waiting > 0) await AclEngine.bumpEpoch('acl', client);
  return waiting;
}

/** One of them with the entry it belongs to and, for a change, what the log has of it. */
const WITH_ITS_SOURCE = `
  SELECT h.*, e.kind AS entry_kind, e.node_ids, e.subject, a.message AS said, a.metadata_json AS details
    FROM stand_in_held h JOIN stand_in_entries e ON e.number = h.number AND e.n = h.n
    LEFT JOIN audit_events a ON h.kind = 'change' AND a.id::text = h.target_id`;

/** What it is about besides itself: by this the log is read too. */
const refersTo = ({ before, details, entry_kind, node_ids }) => ({
  before,
  details,
  ...(entry_kind === 'device' && { from: node_ids })
});

const isHidden = (thing, untold) => untold({ target_id: thing.target_id, message: thing.said ?? '' }, refersTo(thing));

/** The answer of an administrator to one of them: 'yes' gives it back, 'leave' leaves it as it is, for good. */
async function decide(id, decision, actor, ipAddress) {
  const work = async (client) => {
    const { rows } = await client.query(`${WITH_ITS_SOURCE} WHERE h.id = $1 FOR UPDATE OF h`, [id]);
    const thing = rows[0];
    if (!thing || isHidden(thing, await aboutHidden(client, sightOf(actor)))) {
      throw refuse(404, 'not_held', 'There is no such thing');
    }
    if (thing.decision) throw refuse(409, 'already_decided', 'This was already decided');
    if (thing.stopped && thing.kind === 'device') {
      await settleDevice(client, thing, decision, actor);
    } else if (thing.stopped && decision === 'yes') {
      try {
        await KINDS[thing.kind].giveBack(client, thing, actor);
      } catch (err) {
        // What it belonged to is gone, or it exists again.
        if (!/^23/.test(err.code)) throw err;
        throw refuse(409, 'cannot_come_back', 'This cannot be given back any more: make it anew');
      }
      await AclEngine.bumpEpoch('acl', client);
    }
    await client.query('UPDATE stand_in_held SET decision = $2, decided_at = NOW(), decided_by = $3 WHERE id = $1', [
      id,
      decision,
      actor.id
    ]);
    const yes = decision === 'yes';
    return recordAuditEvent(client, {
      eventType: yes ? 'STAND_IN_HELD_RETURNED' : 'STAND_IN_HELD_LEFT',
      organizationId: thing.organization_id,
      severity: yes ? 'warn' : 'info',
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetId: thing.kind === 'change' ? thing.before?.about : thing.target_id,
      targetType: { device: 'node', person: 'user' }[thing.kind] ?? thing.kind,
      message: `${actor.username} ${yes ? 'agreed to' : 'did not agree to'} what was made during survival mode: ${thing.kind} ${thing.name || thing.target_id}`,
      metadata: { number: Number(thing.number), ...refersTo(thing) },
      ipAddress
    });
  };
  forwardAuditEvent(await RoleGroups.locked(() => EnrollmentService.transaction(work)));
}

/** As the list of devices that wait for an approval would do it. Decided there meanwhile, it is decided. */
async function settleDevice(client, thing, decision, actor) {
  const { rows } = await client.query('SELECT * FROM nodes WHERE id = $1 FOR UPDATE', [thing.target_id]);
  if (rows[0]?.admission_hold !== 'pending_approval') return;
  await DeviceAdmission.settle(client, rows[0], decision === 'yes' ? 'approve' : 'reject', actor);
}

/** For the page. What has to do with something hidden from this sight is left out, and nothing says so. */
async function view(sight) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT t.*, u.username AS because_of FROM (${WITH_ITS_SOURCE} WHERE h.decision IS NULL) t
       LEFT JOIN users u ON t.entry_kind = 'person' AND u.id = t.subject
      ORDER BY t.made_at DESC NULLS LAST, t.id`
  );
  const untold = await aboutHidden(pool, sight);
  return rows
    .filter((thing) => !isHidden(thing, untold))
    .slice(0, 500)
    .map(({ id, number, kind, name, organization_id, stopped, made_at, held_at, because_of }) => {
      return { id, number: Number(number), kind, name, organization_id, stopped, made_at, held_at, because_of };
    });
}

module.exports = { find, hold, decide, view };
