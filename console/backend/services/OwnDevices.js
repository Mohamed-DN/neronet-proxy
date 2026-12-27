/**
 * "My own devices see each other" (ADR 0088): the devices of one person reach each other without a rule for each.
 *
 * It is worked out here into rules that stand after all others, and every reader of rules gets them from
 * AclEngine.listRules: the nodes, the simulator, the preview and the policy tests cannot disagree. Whatever drops wins.
 *
 * A device takes part once it was confirmed, by its person with a second factor or by an administrator, for this person
 * and this key. One that carries the traffic of others is only reached: what leaves it may be somebody else's.
 */
const { getPgPool, isPostgres } = require('../db/index');
const { logAuditEvent } = require('../utils/audit');
const { normalisePublicKeyHex } = require('../utils/crypto');
const DevicePersonService = require('./DevicePersonService');
const EnrollmentService = require('./EnrollmentService');
const { EXIT_ROLES } = require('./ExitService');

const MODES = ['off', 'person', 'admin'];
/** After every rule that somebody wrote, whatever its number. */
const LAST = Number.MAX_SAFE_INTEGER;

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });
const keyOf = (stored) => normalisePublicKeyHex(stored)?.toLowerCase();
const hidden = `EXISTS (SELECT 1 FROM compartments c
  WHERE c.id = COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default')) AND c.is_hidden)`;

async function modeOf(organizationId, client = getPgPool()) {
  if (!isPostgres()) return 'off';
  const { rows } = await client.query('SELECT own_devices FROM organizations WHERE id = $1', [organizationId]);
  return rows[0]?.own_devices ?? 'off';
}

/** The devices with a person, and whether each was confirmed for that person with the key it has now. */
async function devicesOf(organizationId, client = getPgPool()) {
  const people = await DevicePersonService.peopleOf(organizationId, client);
  if (people.size === 0) return [];
  const { rows } = await client.query(
    `SELECT n.id, n.name, n.created_at, n.overlay_ipv4, n.public_key, n.is_quarantined OR n.admission_hold IS NOT NULL AS shut,
            ${hidden} AS hidden, o.user_id AS confirmed_for, o.public_key_hex, o.by_administrator,
            n.role = ANY($2) OR n.profile_gateway_endpoint IS NOT NULL OR n.lan_networks <> '{}'
              OR EXISTS (SELECT 1 FROM network_routes r, jsonb_array_elements(r.routing_peers) p
                          WHERE p->>'node_id' = n.id) AS forwards
       FROM nodes n LEFT JOIN own_devices o ON o.node_id = n.id
      WHERE n.id = ANY($1) AND n.overlay_ipv4 IS NOT NULL ORDER BY n.id`,
    [[...people.keys()], EXIT_ROLES]
  );
  return rows.map(({ confirmed_for: confirmedFor, public_key_hex: key, ...node }) => {
    const person = people.get(node.id);
    const confirmed = confirmedFor === person.person_id && key === keyOf(node.public_key);
    return { ...node, ...person, confirmed, address: String(node.overlay_ipv4).split('/')[0] };
  });
}

/** One rule for each person with two devices or more that take part. None while the switch is off. */
async function rulesOf(organizationId, client = getPgPool()) {
  const mode = await modeOf(organizationId, client);
  if (mode === 'off') return [];
  const taking = (await devicesOf(organizationId, client)).filter(
    (d) => d.confirmed && !d.shut && (mode === 'person' || d.by_administrator)
  );
  return [...Map.groupBy(taking, (d) => d.person_id)]
    .filter(([, devices]) => devices.length > 1)
    .map(([person, devices]) => {
      const end = (some) => ({ allow: new Set(some.map((d) => d.address)), block: new Set() });
      const group = { id: `own-${person}`, name: 'own devices' };
      return {
        id: group.id,
        own: true,
        priority: LAST,
        source_group_id: group.id,
        source_group: group,
        source_members: end(devices.filter((d) => !d.forwards)),
        destination_group_id: group.id,
        destination_group: group,
        destination_members: end(devices),
        protocol: 'ALL',
        port_start: null,
        port_end: null,
        action: 'ACCEPT',
        description: 'Devices of the same person',
        enabled: true,
        organization_id: organizationId
      };
    });
}

/** Writes down that a device takes part. The caller has made sure of who says so. */
async function confirm(client, nodeId, userId, byAdministrator) {
  const { rows } = await client.query('SELECT public_key FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]);
  const key = keyOf(rows[0]?.public_key);
  if (!key) return false;
  await client.query(
    `INSERT INTO own_devices (node_id, user_id, public_key_hex, by_administrator) VALUES ($1, $2, $3, $4)
     ON CONFLICT (node_id) DO UPDATE SET user_id = $2, public_key_hex = $3, by_administrator = $4,
       -- Said again of the same device is no news, and raises no second alert.
       confirmed_at = CASE WHEN own_devices.user_id = $2 AND own_devices.public_key_hex = $3
                           THEN own_devices.confirmed_at ELSE NOW() END`,
    [nodeId, userId, key, byAdministrator]
  );
  return true;
}

// --- For whoever has the devices --------------------------------------------------

/** The caller's own devices that can take part, for their page. Null while the switch is off. */
async function mine(organizationId, userId) {
  const mode = await modeOf(organizationId);
  if (mode === 'off') return null;
  const { state } = await require('./MfaSessionService').prepareFreshProof(userId);
  const devices = (await devicesOf(organizationId)).filter((d) => d.person_id === userId && !d.shut && !d.hidden);
  const { rows } = await getPgPool().query(
    'SELECT node_id, request_ip FROM app_sessions WHERE user_id = $1 AND revoked_at IS NULL',
    [userId]
  );
  const addedFrom = new Map(rows.map((r) => [r.node_id, r.request_ip]));
  return {
    // Without a second factor of their own an administrator does it, by naming them as the person of the device.
    may_confirm: mode === 'person' && state === 'needed',
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name || d.id,
      added_at: d.created_at,
      added_from: addedFrom.get(d.id) ?? null,
      on: d.confirmed && (mode === 'person' || d.by_administrator)
    }))
  };
}

async function ownDevice(client, organizationId, userId, nodeId) {
  const device = (await devicesOf(organizationId, client)).find((d) => d.id === nodeId);
  if (!device || device.person_id !== userId || device.shut || device.hidden) {
    throw refuse(404, 'no_such_device', 'no such device of yours');
  }
  return device;
}

/** Lets one of the caller's own devices reach the others. A stolen session or password alone is not enough for that. */
async function letIn(organizationId, nodeId, user, { proof, ipAddress }) {
  const MfaSessionService = require('./MfaSessionService');
  if ((await modeOf(organizationId)) !== 'person') {
    throw refuse(403, 'administrator_confirms', 'An administrator has to do this');
  }
  const prepared = await MfaSessionService.prepareFreshProof(user.id);
  if (prepared.state !== 'needed') throw refuse(403, 'administrator_confirms', 'An administrator has to do this');
  const device = await EnrollmentService.transaction(async (client) => {
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [user.id]);
    await client.query('SELECT 1 FROM nodes WHERE id = $1 FOR UPDATE', [nodeId]);
    const found = await ownDevice(client, organizationId, user.id, nodeId);
    const shown = await MfaSessionService.applyFreshProof(client, user.id, prepared, proof);
    if (shown !== 'ok') throw refuse(400, `second_factor_${shown}`, 'A code of your own authenticator is needed');
    if (!(await confirm(client, nodeId, user.id, false))) throw refuse(409, 'no_key', 'this device has no key');
    return found;
  });
  audit(organizationId, 'OWN_DEVICE_CONFIRMED', device, user, ipAddress, 'reaches the other devices of');
}

/** Takes it back, without a proof: it only closes. */
async function takeOut(organizationId, nodeId, user, ipAddress) {
  const device = await ownDevice(getPgPool(), organizationId, user.id, nodeId);
  await getPgPool().query('DELETE FROM own_devices WHERE node_id = $1 AND user_id = $2', [nodeId, user.id]);
  audit(organizationId, 'OWN_DEVICE_ENDED', device, user, ipAddress, 'no longer reaches the other devices of');
}

const audit = (organizationId, eventType, device, user, ipAddress, does) =>
  logAuditEvent({
    eventType,
    organizationId,
    severity: 'warning',
    actorUserId: user.id,
    actorUsername: user.username,
    targetId: device.id,
    targetType: 'node',
    message: `${device.name || device.id} ${does} ${user.username}`,
    ipAddress
  });

// --- For administrators -------------------------------------------------------------

/** The switch and the devices it is about, for the page. */
async function view(organizationId, seesHidden) {
  const { rows } = await getPgPool().query('SELECT id, username FROM users');
  const names = new Map(rows.map((u) => [u.id, u.username]));
  return {
    mode: await modeOf(organizationId),
    devices: (await devicesOf(organizationId))
      .filter((d) => !d.shut && (seesHidden || !d.hidden))
      .map((d) => ({
        id: d.id,
        name: d.name || d.id,
        person: names.get(d.person_id),
        source: d.person_source,
        forwards: d.forwards,
        confirmed: d.confirmed
      }))
  };
}

/**
 * Sets the switch, which devices take part and, in one step with it, what happens without a rule. Those left out are asked
 * for again by their person. Judged by the policy tests and undone when one breaks; with `look` undone in any case.
 */
async function set(organizationId, { mode, devices, defaultPolicy }, { seesHidden, look = null }) {
  const AclEngine = require('./AclEngine');
  const AclPolicyGuard = require('./AclPolicyGuard');
  const stateOf = async (client) => ({
    rules: await AclEngine.listRules(organizationId, client),
    defaultPolicy: (await client.query('SELECT default_policy FROM organizations WHERE id = $1', [organizationId]))
      .rows[0].default_policy
  });
  return AclPolicyGuard.withPolicyLock(async () => {
    const client = await getPgPool().connect();
    let sides;
    try {
      await client.query('BEGIN');
      const before = await stateOf(client);
      await client.query(
        `UPDATE organizations SET own_devices = $2, default_policy = COALESCE($3, default_policy), updated_at = NOW()
          WHERE id = $1`,
        [organizationId, mode, defaultPolicy ?? null]
      );
      if (mode === 'off') {
        // Also those that are blocked or signed out now, which would come back later without having been shown.
        await client.query(
          `DELETE FROM own_devices o USING nodes n
            WHERE n.id = o.node_id AND COALESCE(n.organization_id, 'org-default') = $1 AND ($2 OR NOT ${hidden})`,
          [organizationId, seesHidden]
        );
      }
      const chosen = new Set(devices);
      const known = (await devicesOf(organizationId, client)).filter((d) => !d.shut && (seesHidden || !d.hidden));
      if (devices.some((id) => !known.some((d) => d.id === id))) {
        throw refuse(400, 'no_such_device', 'one of the devices is not there or has no person');
      }
      for (const device of known) {
        if (!chosen.has(device.id)) await client.query('DELETE FROM own_devices WHERE node_id = $1', [device.id]);
        else if (!device.confirmed || !device.by_administrator)
          await confirm(client, device.id, device.person_id, true);
      }
      const after = await stateOf(client);
      sides = { before, after };
      if (look) {
        await client.query('ROLLBACK');
      } else {
        const failures = await AclPolicyGuard.failingTests({
          organizationId,
          defaultPolicy: after.defaultPolicy,
          client
        });
        if (failures.length > 0) throw AclPolicyGuard.refusal(failures);
        await AclEngine.bumpEpoch('acl', client);
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    return look ? look(sides) : sides;
  });
}

module.exports = { MODES, modeOf, rulesOf, confirm, mine, letIn, takeOut, view, set };
