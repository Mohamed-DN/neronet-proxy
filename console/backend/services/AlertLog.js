/**
 * The page of the alerts (ADR 0095): what needs a hand now, and what was over in the last days.
 *
 * What there is now is read from the same place as what rings (AlertService.OPEN), so the two cannot differ. The past is a row
 * for each, without a name. Names are looked up for who reads it, by what they may see at that moment.
 */
const { getPgPool, isPostgres } = require('../db/index');
const AlertService = require('./AlertService');
const PrivacyService = require('./PrivacyService');

const KEEP_DAYS = 7;
/** For one organization. Whoever can cause alerts can cause many. */
const KEEP_AT_MOST = 500;
const SHOWN = 200;
/** One that comes back within this time never went: a device that comes and goes is one line. */
const SAME_MINUTES = 60;

/** The device of a row is in a hidden group. */
const HIDDEN = `EXISTS (SELECT 1 FROM nodes n WHERE n.id = l.node_id AND NOT (${AlertService.visible}))`;

/** What there is now, without what only the person of a hidden device is told (own-device). */
const SHOWN_NOW = `SELECT l.* FROM (${AlertService.OPEN}) l WHERE NOT ${HIDDEN}`;

/** Writes down what began and what is over. Safe from every instance at once. */
async function keep({ settled = true } = {}) {
  if (!isPostgres()) return;
  const pool = getPgPool();
  // What was hidden since is not remembered either, also when it is shown again, or deleted.
  await pool.query(
    `DELETE FROM alert_log l WHERE l.ended_at < NOW() - INTERVAL '${KEEP_DAYS} days' OR (l.node_id IS NOT NULL AND ${HIDDEN})`
  );
  const { rows: open } = await pool.query(SHOWN_NOW, [settled, AlertService.EXIT_ROLES]);
  const subjects = open.map((o) => o.subject);
  await pool.query(
    `UPDATE alert_log l SET ended_at = NOW()
      WHERE l.ended_at IS NULL AND l.subject <> ALL($1) AND ($2 OR l.subject NOT SIMILAR TO ${AlertService.LATE})`,
    [subjects, settled]
  );
  const { rowCount: known } = await pool.query('SELECT 1 FROM alert_log WHERE ended_at IS NULL AND subject = ANY($1)', [
    subjects
  ]);
  if (known < new Set(subjects).size) {
    // The same again: the last of its rows goes on.
    await pool.query(
      `UPDATE alert_log l SET ended_at = NULL
        WHERE l.id IN (SELECT MAX(id) FROM alert_log WHERE subject = ANY($1) GROUP BY subject)
          AND l.ended_at > NOW() - INTERVAL '${SAME_MINUTES} minutes'`,
      [subjects]
    );
    await pool.query(
      `INSERT INTO alert_log (subject, kind, organization_id, about, platform, target, node_id)
       SELECT o.subject, o.kind, o.organization_id, o.about, o.platform, o.target, o.node_id
         FROM jsonb_to_recordset($1::jsonb) AS o(subject text, kind text, organization_id text, about text, platform boolean,
                                                 target text, node_id text)
         JOIN organizations g ON g.id = o.organization_id
        WHERE o.about IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = o.about)
       ON CONFLICT (subject) WHERE ended_at IS NULL DO NOTHING`,
      [JSON.stringify(open)]
    );
    await pool.query(
      `DELETE FROM alert_log WHERE id IN (
         SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY organization_id ORDER BY ended_at DESC NULLS FIRST, id DESC) AS place
                           FROM alert_log) l WHERE place > ${KEEP_AT_MOST}) AND ended_at IS NOT NULL`
    );
  }
}

/** The names of what the rows lead to, for those that are still there and not hidden. */
async function namesOf(organizationId, targets) {
  const of = (type) => targets.filter((t) => t?.startsWith(`${type}:`)).map((t) => t.slice(type.length + 1));
  const { rows } = await getPgPool().query(
    `SELECT 'device:' || n.id AS target, n.name FROM nodes n
      WHERE n.id = ANY($2) AND COALESCE(n.organization_id, 'org-default') = $1 AND ${AlertService.visible}
      UNION ALL
     SELECT 'service:' || s.id, s.name FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = ANY($3) AND s.organization_id = $1 AND ${AlertService.visible}
      UNION ALL
     SELECT 'person:' || u.id, u.username FROM users u WHERE u.id = ANY($4)`,
    [organizationId, of('device'), of('service'), of('person')]
  );
  return new Map(rows.map((r) => [r.target, r.name]));
}

/** 'device:abc' as the page wants it. */
const apart = (target) => {
  const at = target.indexOf(':');
  return { type: target.slice(0, at), id: target.slice(at + 1) };
};

/**
 * What somebody would be told of in the organization they work in, or null for who is told nothing there. The same rule as for a
 * message (AlertService.concerns).
 */
async function read(userId, organizationId) {
  const pool = getPgPool();
  const { rows: who } = await pool.query(
    `SELECT u.id AS user_id, b.organization_id, u.role = 'super-admin' AS on_platform, (${AlertService.MAY_HEAR}) AS acts
       FROM users u, (SELECT $2::text AS organization_id) b WHERE u.id = $1 AND (${AlertService.RUNS_IT})`,
    [userId, organizationId]
  );
  if (who.length === 0) return null;
  const mine = (f) => AlertService.concerns(who[0], f);
  const { show_past: showsPast, past_since: since } = await PrivacyService.settings();

  const { rows: open } = await pool.query(
    `SELECT o.*, COALESCE(l.began_at, NOW()) AS since
       FROM (${SHOWN_NOW}) o LEFT JOIN alert_log l ON l.subject = o.subject AND l.ended_at IS NULL`,
    [await AlertService.silenceIsKnown(), AlertService.EXIT_ROLES]
  );
  // When a device did not answer is the past of a device, which can be turned off (ADR 0094).
  const { rows: over } = await pool.query(
    `SELECT l.* FROM alert_log l
      WHERE l.ended_at > NOW() - INTERVAL '${KEEP_DAYS} days' AND (l.node_id IS NULL OR NOT ${HIDDEN})
        AND (l.kind NOT LIKE 'silent%' OR ($1 AND l.began_at >= to_timestamp($2)))
        AND (l.organization_id = $3 OR l.about = $5 OR ($4 AND (l.platform OR l.kind = 'administrator')))
      ORDER BY l.ended_at DESC, l.id DESC`,
    [showsPast, since ?? 0, organizationId, who[0].on_platform, userId]
  );
  const now = open.filter(mine);
  const past = over.filter(mine).slice(0, SHOWN);
  const names = await namesOf(
    organizationId,
    [...now, ...past].map((f) => f.target)
  );
  const place = ({ target }) => (names.has(target) ? { name: names.get(target), target: apart(target) } : {});
  const together = Map.groupBy(now, (f) => `${f.kind}/${names.has(f.target) ? f.target : ''}`);
  return {
    now: [...together.values()]
      .map((of) => ({
        kind: of[0].kind,
        ...((showsPast || !of[0].kind.startsWith('silent')) && {
          since: new Date(Math.min(...of.map((f) => f.since)))
        }),
        count: of.length,
        ...place(of[0])
      }))
      .sort((a, b) => (b.since ?? 0) - (a.since ?? 0)),
    past: past.map((f) => ({ kind: f.kind, since: f.began_at, ended_at: f.ended_at, ...place(f) }))
  };
}

module.exports = { KEEP_DAYS, KEEP_AT_MOST, keep, read };
