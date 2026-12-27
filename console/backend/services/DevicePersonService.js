/**
 * Who a device's traffic belongs to, for services on the mesh that ask their node (pkg/meshnode/whois.go).
 *
 * The answer errs towards "nobody". nodes.user_id is the account that prepared the enrolment and is never
 * used; see migration 065.
 */
const { isPostgres, getPgPool } = require('../db/index');
const { normalisePublicKeyHex } = require('../utils/crypto');
const EnrollmentService = require('./EnrollmentService');
const { retryDeadlock } = require('../utils/retryDeadlock');
const { EXIT_ROLES } = require('./ExitService');

// An account that may be used now and belongs to the organisation, $1. The membership says that, not
// users.organization_id, which stays as it was when a member is removed. An account that was never put in an
// organisation has neither and belongs to the default one, as everywhere else.
const ACTIVE_MEMBER = `u.status = 'active'
  AND (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $1)
       OR ($1 = 'org-default' AND u.organization_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id)))`;

/**
 * The devices of an organisation that stand for one person, as Map(node id -> { person_id, person_source }).
 *
 * `assigned`: an administrator named the person. `declared`: whoever added the device with a store app said that only
 * they use it. `signed-in`: the person signed in on the device's app. Where two different people are named the device
 * is shared and has none. An account that is not active or
 * not of the organisation is nobody, and an assignment to one does not fall back to who signed in.
 *
 * No clock is read here: an expired session counts until the sweep ends it, because that is what moves the version
 * of the netmap. Two builds at one version must be the same document.
 */
async function peopleOf(organizationId, client = getPgPool()) {
  const { rows } = await client.query(
    `SELECT n.id, n.person_user_id AS named, n.person_source AS source,
            EXISTS (SELECT 1 FROM users u WHERE u.id = n.person_user_id AND ${ACTIVE_MEMBER}) AS named_ok,
            ARRAY(SELECT DISTINCT s.user_id FROM app_sessions s JOIN users u ON u.id = s.user_id
                   WHERE s.node_id = n.id AND s.revoked_at IS NULL AND ${ACTIVE_MEMBER}) AS signed_in
       FROM nodes n
      WHERE COALESCE(n.organization_id, 'org-default') = $1
        AND (n.person_user_id IS NOT NULL
             OR EXISTS (SELECT 1 FROM app_sessions s WHERE s.node_id = n.id AND s.revoked_at IS NULL))`,
    [organizationId || 'org-default']
  );
  const people = new Map();
  for (const { id, named, source, named_ok: namedOk, signed_in: signedIn } of rows) {
    // An administrator chose nobody, or the account of whoever they chose is gone.
    if (!named && source === 'assigned') continue;
    if (named && !namedOk) continue;
    const persons = new Set(named ? [named, ...signedIn] : signedIn);
    if (persons.size !== 1) continue;
    people.set(id, { person_id: [...persons][0], person_source: named ? source : 'signed-in' });
  }
  return people;
}

/**
 * What an administrator needs to choose the person of a device: who was named, whether by the person themselves
 * (`declared`), who signed in on it, who therefore counts (null for nobody), and who may be named.
 */
async function describe(nodeId, organizationId) {
  const org = organizationId || 'org-default';
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT n.person_user_id, n.person_source, (SELECT username FROM users WHERE id = n.person_user_id) AS person_username,
            COALESCE((SELECT json_agg(DISTINCT jsonb_build_object('id', u.id, 'username', u.username))
                        FROM app_sessions s JOIN users u ON u.id = s.user_id
                       WHERE s.node_id = n.id AND s.revoked_at IS NULL AND ${ACTIVE_MEMBER}), '[]') AS signed_in
       FROM nodes n WHERE n.id = $2`,
    [org, nodeId]
  );
  const members = await pool.query(`SELECT u.id, u.username FROM users u WHERE ${ACTIVE_MEMBER} ORDER BY u.username`, [
    org
  ]);
  const { person_user_id: id, person_source: source, person_username: username, signed_in: signedIn } = rows[0];
  const counts = (await peopleOf(org)).get(nodeId);
  return {
    assigned: id ? { id, username } : null,
    declared: Boolean(id) && source === 'declared',
    nobody: !id && source === 'assigned',
    signed_in: signedIn,
    person_id: counts ? counts.person_id : null,
    members: members.rows
  };
}

/**
 * An administrator names the person of a device, or nobody with null, which also holds against what whoever added it
 * says and who signed in on it. The person must be an active member of the device's
 * organisation. Returns false when they are not. With `signedIn` they leave it to who signs in on the device.
 */
async function assign(nodeId, organizationId, userId, { signedIn = false } = {}) {
  return retryDeadlock(() =>
    EnrollmentService.transaction(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE nodes SET person_user_id = $3, person_source = CASE WHEN $4 THEN NULL ELSE 'assigned' END, updated_at = NOW()
          WHERE id = $2 AND COALESCE(organization_id, 'org-default') = $1
            AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = $3 AND ${ACTIVE_MEMBER}))`,
        [organizationId || 'org-default', nodeId, signedIn ? null : userId, signedIn]
      );
      // Named by an administrator is confirmed by one (ADR 0088), once the switch is on. Before that it opens nothing,
      // and its person would be told that it does; turning the switch on proposes it.
      const OwnDevices = require('./OwnDevices');
      if (
        rowCount === 1 &&
        userId &&
        !signedIn &&
        (await OwnDevices.modeOf(organizationId || 'org-default', client)) !== 'off'
      )
        await OwnDevices.confirm(client, nodeId, userId, true);
      return rowCount === 1;
    })
  );
}

/**
 * Whoever added a device with a store app says whether only they use it. Returns whether that changed anything, or null
 * when it is not for them to say: an administrator has said it, or they are not an active member.
 */
async function declare(nodeId, organizationId, userId, onlyMe) {
  return retryDeadlock(() =>
    EnrollmentService.transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT person_user_id FROM nodes WHERE id = $2 AND user_id = $3 AND device_kind = 'profile'
            AND COALESCE(organization_id, 'org-default') = $1 AND person_source IS DISTINCT FROM 'assigned'
            AND (person_user_id IS NULL OR person_source IS NOT NULL)
            AND EXISTS (SELECT 1 FROM users u WHERE u.id = $3 AND ${ACTIVE_MEMBER})
          FOR UPDATE OF nodes`,
        [organizationId || 'org-default', nodeId, userId]
      );
      if (rows.length === 0) return null;
      if ((rows[0].person_user_id !== null) === onlyMe) return false;
      await client.query(`UPDATE nodes SET person_user_id = $2, person_source = $3, updated_at = NOW() WHERE id = $1`, [
        nodeId,
        onlyMe ? userId : null,
        onlyMe ? 'declared' : null
      ]);
      return true;
    })
  );
}

/**
 * The devices whose own address a node may receive packets from, given the peer entries it was sent.
 *
 * Built from the peers' allowed addresses rather than from the policy: WireGuard drops a packet whose source its
 * peer does not hold, so an address on this list can only come from the device named, or from the gateway named in
 * `via`, which checks its devices the same way.
 *
 * `forwards` marks a device that carries other machines' traffic. It is stated, not left out, so that a service
 * can tell an administrator why it refuses the device.
 */
async function identitiesOf(organizationId, rows, peers, revoked, gatewayOf) {
  if (!isPostgres() || peers.length === 0) return [];
  const people = await peopleOf(organizationId);
  const routers = new Set(
    (
      await getPgPool().query("SELECT p->>'node_id' AS id FROM network_routes, jsonb_array_elements(routing_peers) p")
    ).rows.map((r) => r.id)
  );
  const holder = new Map();
  for (const peer of peers) {
    // A prefix two peers hold says nothing about who sends from it.
    for (const prefix of peer.allowed_ips) holder.set(prefix, holder.has(prefix) ? null : peer.node_id);
  }

  const identities = [];
  for (const row of rows) {
    const via = row.overlay_ipv4 && holder.get(`${row.overlay_ipv4}/32`);
    const key = normalisePublicKeyHex(row.public_key);
    if (!via || !key || revoked.has(key.toLowerCase())) continue;
    // Another node holding the address is the device's gateway, or a route that covers the address, which proves nothing.
    if (via !== row.id && (row.device_kind !== 'profile' || via !== gatewayOf(row))) continue;
    const identity = {
      node_id: row.id,
      public_key_hex: key.toLowerCase(),
      addresses: [row.overlay_ipv4, row.overlay_ipv6].filter(Boolean).map(String)
    };
    if (via !== row.id) identity.via = via;
    if (EXIT_ROLES.includes(row.role) || row.profile_gateway_endpoint || routers.has(row.id)) {
      identity.forwards = true;
    }
    Object.assign(identity, people.get(row.id));
    identities.push(identity);
  }
  return identities;
}

/** Whether an account may be used now and belongs to the organisation. */
async function isMember(organizationId, userId, client = getPgPool()) {
  const { rowCount } = await client.query(`SELECT 1 FROM users u WHERE u.id = $2 AND ${ACTIVE_MEMBER}`, [
    organizationId || 'org-default',
    userId
  ]);
  return rowCount === 1;
}

/** Whether somebody else is the person of this device now. Whoever enrolled it may still see it, and change nothing. */
const givenToAnother = (node, user) => Boolean(node.person_user_id) && node.person_user_id !== user.id;

module.exports = {
  givenToAnother,
  ACTIVE_MEMBER,
  assign,
  declare,
  describe,
  peopleOf,
  isMember,
  identitiesOf
};
