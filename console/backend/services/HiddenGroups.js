'use strict';

/**
 * What a reader may know of the hidden groups (ADR 0098).
 *
 * A hidden group belongs to the opening passwords for which it was opened, not to the organisation: `users.hidden_place`
 * is a word made anew with each opening password, and `hidden_openings` says which groups it opens. An opening password
 * set from an ordinary session is a new, empty place, and nothing tells it from one that opens something.
 *
 * `sight` is what stands for a reader everywhere below the routes: the place of a session that was opened with the
 * password, or NONE. EVERYTHING is for the server's own reckoning and its commands: no session is ever given it.
 */
const { getPgPool } = require('../db');

const NONE = 'standard';
const EVERYTHING = 'root';
const DEFAULT_ORG = 'org-default';

const sightOf = (user) => user?.sight || NONE;

const compartmentOf = (node) =>
  `COALESCE(${node}.compartment_id, 'cmp-' || COALESCE(${node}.organization_id, '${DEFAULT_ORG}'))`;

/** SQL: whether the group `group` is hidden from the sight in `param` ("$3"), or without one from everybody. */
const closedTo = (group, param = null) =>
  param === null
    ? `${group}.is_hidden`
    : `(${group}.is_hidden AND ${param}::text IS DISTINCT FROM '${EVERYTHING}' AND NOT EXISTS (
         SELECT 1 FROM hidden_openings opening
          WHERE opening.compartment_id = ${group}.id AND opening.place::text = ${param}::text))`;

/** SQL: whether the device `node` stands in a group that is hidden from the sight in `param`. */
const hiddenNode = (node, param = null) =>
  `EXISTS (SELECT 1 FROM compartments h WHERE h.id = ${compartmentOf(node)} AND ${closedTo('h', param)})`;

/**
 * The device that a request names in its address, or null: there is none, or it is in a group hidden from the caller. Every
 * route answers the two alike, whatever it was asked to do, to the owner of the device too: they open their hidden groups.
 */
async function nodeInSight(req) {
  const { rows } = await getPgPool().query(`SELECT n.* FROM nodes n WHERE n.id = $1 AND NOT ${hiddenNode('n', '$2')}`, [
    req.params.id,
    sightOf(req.user)
  ]);
  return rows[0] || null;
}

/** The group is open to whoever makes it hidden. */
async function openTo(client, compartmentId, sight) {
  await client.query(
    'INSERT INTO hidden_openings (compartment_id, place) VALUES ($1, $2::text::uuid) ON CONFLICT DO NOTHING',
    [compartmentId, sight]
  );
}

/** Opens one more place for a group of the organisation, that of a person who is in it. Nothing tells whether they have one. */
async function giveTo(organizationId, compartmentId, userId, db = getPgPool()) {
  await db.query(
    `INSERT INTO hidden_openings (compartment_id, place)
     SELECT c.id, u.hidden_place FROM compartments c JOIN users u ON u.id = $3 AND u.hidden_place IS NOT NULL
       JOIN memberships m ON m.user_id = u.id AND m.organization_id = c.organization_id
      WHERE c.id = $2 AND c.organization_id = $1 AND c.is_hidden ON CONFLICT DO NOTHING`,
    [organizationId, compartmentId, userId]
  );
}

/** Closes a group for every other place. */
const keepAlone = (compartmentId, sight, db = getPgPool()) =>
  db.query('DELETE FROM hidden_openings WHERE compartment_id = $1 AND place::text <> $2', [compartmentId, sight]);

module.exports = {
  NONE,
  EVERYTHING,
  sightOf,
  compartmentOf,
  closedTo,
  hiddenNode,
  nodeInSight,
  openTo,
  giveTo,
  keepAlone
};
