'use strict';

/**
 * What an entry of the log is about, by its name. The pages say what happened in their own language; the server's English
 * sentence, which has the name in it, stays in the details.
 */
const { getPgPool } = require('../db');
const { nodeVisibility } = require('./FleetVisibility');

/** Which ids are still there, seen or not. A person is not a secret of a hidden sub-network, so the entry may name them. */
const STILL_THERE = {
  node: 'SELECT id FROM nodes WHERE id = ANY($1)',
  service: 'SELECT id FROM services WHERE id = ANY($1)',
  compartment: 'SELECT id FROM compartments WHERE id = ANY($1)',
  access_group: 'SELECT id FROM access_groups WHERE id = ANY($1)'
};

/** $1: the ids. A device in a hidden sub-network, what runs on it and the sub-network itself are not looked up. */
function lookups(accessTier, { organizationId }) {
  const visible = nodeVisibility(accessTier, { organizationId }, 1);
  const own = organizationId === undefined ? [] : [organizationId];
  const ofNetwork = own.length ? 'x.organization_id = $2' : 'TRUE';
  return {
    node: [
      `SELECT n.id, n.name FROM nodes n ${visible.join} WHERE n.id = ANY($1) AND ${visible.where}`,
      visible.params
    ],
    service: [
      `SELECT s.id, s.name FROM services s JOIN nodes n ON n.id = s.node_id ${visible.join}
        WHERE s.id = ANY($1) AND ${visible.where}`,
      visible.params
    ],
    compartment: [
      `SELECT x.id, x.name FROM compartments x
        WHERE x.id = ANY($1) AND ${ofNetwork} ${accessTier === 'root' ? '' : 'AND NOT x.is_hidden'}`,
      own
    ],
    access_group: [`SELECT x.id, x.name FROM access_groups x WHERE x.id = ANY($1) AND ${ofNetwork}`, own],
    user: [
      `SELECT x.id, x.username AS name FROM users x WHERE x.id = ANY($1) AND (${ofNetwork}
         ${own.length ? 'OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = x.id AND m.organization_id = $2)' : ''})`,
      own
    ]
  };
}

/** What was deleted has no name any more but the one written down then. */
function writtenDown(entry, details) {
  if (typeof details?.before?.name === 'string') return details.before.name;
  const [, rest] = /^(?:Node|Device|User) (.+)/.exec(entry.message || '') || [];
  const end = rest?.indexOf(` (${entry.target_id})`) ?? -1;
  return end > 0 ? rest.slice(0, end) : null;
}

/**
 * Whether an entry is about something hidden: the id of a hidden sub-network, of what is in it or of what was deleted from it
 * stands in it. Only ids count, which nobody can guess: whoever writes a rule for an address, or gives something a name, must
 * not learn from the log that there is a hidden device with it.
 */
async function aboutHidden() {
  const { rows } = await getPgPool().query(
    `WITH vault AS (SELECT id FROM compartments WHERE is_hidden),
          device AS (SELECT id FROM nodes
                      WHERE COALESCE(compartment_id, 'cmp-' || COALESCE(organization_id, 'org-default')) IN (SELECT id FROM vault))
     SELECT id FROM vault UNION SELECT id FROM device UNION SELECT id FROM hidden_gone
     UNION SELECT id FROM services WHERE node_id IN (SELECT id FROM device)`
  );
  if (rows.length === 0) return () => false;
  const ids = new Set(rows.map((row) => row.id));
  const says = (value) => {
    // A full stop or a colon at the end of a word is of the sentence.
    if (typeof value === 'string') {
      return (value.match(/[\w.:-]+/g) || []).some((word) => ids.has(word) || ids.has(word.replace(/[.:]+$/, '')));
    }
    if (value === null || typeof value !== 'object') return false;
    return Object.entries(value).some(([key, below]) => ids.has(key) || says(below));
  };
  return (entry, details) => ids.has(entry.target_id) || says(entry.message) || says(details);
}

/**
 * What a reader of the log is told: the name of what each entry is about, by the id of the entry, and the entries of which
 * nothing is said because they are about something that is hidden from this reader.
 */
async function forReader(entries, accessTier, scope, detailsOf) {
  const about = accessTier === 'root' ? () => false : await aboutHidden();
  const hidden = new Set(entries.filter((entry) => about(entry, detailsOf(entry))).map((entry) => entry.id));
  const names = await namesOf(
    entries.filter((entry) => !hidden.has(entry.id)),
    accessTier,
    scope,
    detailsOf
  );
  return { names, hidden };
}

/** A map from the id of an entry to the name of what it is about, for those that have one. */
async function namesOf(entries, accessTier, scope, detailsOf) {
  const live = new Map();
  // There, but not for this reader: the entry must not say the name instead.
  const withheld = new Set();
  await Promise.all(
    Object.entries(lookups(accessTier, scope)).map(async ([type, [statement, params]]) => {
      const ids = [...new Set(entries.filter((e) => e.target_type === type && e.target_id).map((e) => e.target_id))];
      if (ids.length === 0) return;
      const { rows } = await getPgPool().query(statement, [ids, ...params]);
      for (const { id, name } of rows) live.set(`${type}:${id}`, name);
      const missing = ids.filter((id) => !live.has(`${type}:${id}`));
      if (missing.length === 0 || !STILL_THERE[type]) return;
      const there = await getPgPool().query(STILL_THERE[type], [missing]);
      for (const { id } of there.rows) withheld.add(`${type}:${id}`);
    })
  );
  const names = new Map();
  for (const entry of entries) {
    const key = `${entry.target_type}:${entry.target_id}`;
    if (withheld.has(key)) continue;
    const name = live.get(key) ?? writtenDown(entry, detailsOf(entry));
    if (name) names.set(entry.id, name);
  }
  return names;
}

module.exports = { forReader };
