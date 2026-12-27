'use strict';

/**
 * What an entry of the log is about, by its name. The pages say what happened in their own language; the server's English
 * sentence, which has the name in it, stays in the details.
 */
const { getPgPool } = require('../db');
const { nodeVisibility } = require('./FleetVisibility');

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
    // Whoever may read an entry may know whom it is about: its sentence says it too.
    user: ['SELECT id, username AS name FROM users WHERE id = ANY($1)', []]
  };
}

/** What was deleted has no name any more but the one written down then. */
function writtenDown(entry, details) {
  if (typeof details?.before?.name === 'string') return details.before.name;
  const [, rest] = /^(?:Node|Device|User) (.+)/.exec(entry.message || '') || [];
  const end = rest?.indexOf(` (${entry.target_id})`) ?? -1;
  return end > 0 ? rest.slice(0, end) : null;
}

/** A map from the id of an entry to the name of what it is about, for those that have one. */
async function namesOf(entries, accessTier, scope, detailsOf) {
  const live = new Map();
  await Promise.all(
    Object.entries(lookups(accessTier, scope)).map(async ([type, [statement, params]]) => {
      const ids = [...new Set(entries.filter((e) => e.target_type === type && e.target_id).map((e) => e.target_id))];
      if (ids.length === 0) return;
      const { rows } = await getPgPool().query(statement, [ids, ...params]);
      for (const { id, name } of rows) live.set(`${type}:${id}`, name);
    })
  );
  const names = new Map();
  for (const entry of entries) {
    const name = live.get(`${entry.target_type}:${entry.target_id}`) ?? writtenDown(entry, detailsOf(entry));
    if (name) names.set(entry.id, name);
  }
  return names;
}

module.exports = { namesOf };
