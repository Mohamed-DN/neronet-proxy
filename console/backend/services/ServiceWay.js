/**
 * The way of one person to one service (ADR 0093), for an administrator who wonders where it ends: their devices, the
 * access they have and what closes it all the same, and the computer the service is on.
 *
 * Everything here is what the administrator who asks may know of. A device in a hidden sub-network is left out before
 * anything is worked out, so that no name, no count and no reason comes from it, as in ServiceAccess.list.
 */
const { getPgPool } = require('../db/index');
const ProfileHandshake = require('./ProfileHandshake');
const WholeNetwork = require('./WholeNetwork');
const { hiddenNode } = require('./HiddenGroups');

const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

/** When each device was last heard of, and whether it is connected: by its word, or by the handshake its gateway saw. */
async function heardOf(rows) {
  const beats = await WholeNetwork.lastHeard(rows);
  return new Map(
    rows.map((n) => {
      const profile = n.device_kind === 'profile';
      const at = profile ? new Date(n.last_handshake_at || 0).getTime() : beats.get(n.id);
      const connected = profile
        ? ProfileHandshake.status(n.last_handshake_at) === 'connected'
        : Date.now() - at < WholeNetwork.GONE_AFTER_MS;
      return [n.id, { connected, ...(at > 0 && { heard: new Date(at).toISOString() }) }];
    })
  );
}

const heldBy = (n) => (n.admission_hold ? 'waiting' : n.is_quarantined ? 'isolated' : null);

/** The devices known to be the person's that are in the network. */
async function devicesOf(organizationId, personId, sight) {
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const own = [...people].filter(([, p]) => p.person_id === personId).map(([id]) => id);
  const { rows } = await getPgPool().query(
    `SELECT n.id, COALESCE(n.name, n.id) AS name, n.device_kind, n.last_handshake_at, n.last_heartbeat, n.is_quarantined,
            n.admission_hold
       FROM nodes n WHERE n.id = ANY($1) AND n.overlay_ipv4 IS NOT NULL AND NOT ${hiddenNode('n', '$2')}
      ORDER BY LOWER(n.name), n.id`,
    [own, sight]
  );
  const heard = await heardOf(rows);
  return rows.map((n) => ({ id: n.id, name: n.name, ...heard.get(n.id), ...(heldBy(n) && { held: heldBy(n) }) }));
}

/**
 * What an administrator has to know of somebody before giving them anything: their role, the devices that count as theirs,
 * and those they added that nobody has said anything about, which no access given to them opens. One that an administrator
 * took from everybody, or that somebody else is named for or signed in on, is not offered.
 */
async function personOf(organizationId, personId, sight) {
  const DevicePersonService = require('./DevicePersonService');
  if (!(await DevicePersonService.isMember(organizationId, personId))) {
    throw refuse(404, 'no_such_person', 'no such person in the organisation');
  }
  const { rows } = await getPgPool().query(
    `SELECT u.id, u.username AS name, CASE WHEN u.role = 'super-admin' THEN u.role ELSE COALESCE(m.role, 'member') END AS role
       FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = $2 WHERE u.id = $1`,
    [personId, organizationId]
  );
  const people = await DevicePersonService.peopleOf(organizationId);
  const { rows: added } = await getPgPool().query(
    `SELECT n.id, COALESCE(n.name, n.id) AS name FROM nodes n
      WHERE COALESCE(n.organization_id, 'org-default') = $1 AND n.user_id = $2 AND n.id <> ALL($3) AND n.pass_ends_at IS NULL
        AND n.person_user_id IS NULL AND n.person_source IS NULL
        AND NOT EXISTS (SELECT 1 FROM app_sessions s WHERE s.node_id = n.id AND s.user_id <> $2 AND s.revoked_at IS NULL)
        AND n.overlay_ipv4 IS NOT NULL AND n.profile_gateway_endpoint IS NULL AND n.role <> ALL($4)
        AND NOT ${hiddenNode('n', '$5')}
      ORDER BY LOWER(n.name), n.id`,
    [organizationId, personId, [...people.keys()], require('./ExitService').EXIT_ROLES, sight]
  );
  const devices = await devicesOf(organizationId, personId, sight);
  const { rows: through } = await getPgPool().query(
    `SELECT DISTINCT a.group_id AS id FROM service_admissions_all a JOIN services s ON s.id = a.service_id
       JOIN nodes n ON n.id = s.node_id
      WHERE s.organization_id = $1 AND NOT ${hiddenNode('n', '$4')} AND a.group_id IS NOT NULL AND (a.user_id = $2 OR a.node_id = ANY($3)) ORDER BY 1`,
    [organizationId, personId, devices.map((d) => d.id), sight]
  );
  return { person: rows[0], devices, nobodys: added, groups: through.map((g) => g.id) };
}

/** What lets the person in, each once: their name, a group, everybody, or a device of theirs. Also what is outside its hours. */
async function accessOf(serviceId, personId, devices) {
  const { withHours } = require('./ServiceAccess');
  const { rows } = await getPgPool().query(
    `SELECT a.subject, a.node_id, g.id AS group_id, g.name AS group_name, g.follows,
            a.hours_days, a.hours_from, a.hours_to, a.time_zone, a.outside_hours
       FROM service_admissions_all a LEFT JOIN access_groups g ON g.id = a.group_id
      WHERE a.service_id = $1 AND (a.subject = 'everyone' OR a.user_id = $2 OR a.node_id = ANY($3))
      ORDER BY a.subject DESC, g.name, a.node_id, a.id`,
    [serviceId, personId, devices.map((d) => d.id)]
  );
  const from = new Map();
  for (const a of rows) {
    if (a.group_id)
      from.set(a.group_id, {
        subject: 'group',
        id: a.group_id,
        name: a.group_name,
        ...(a.follows && { follows: a.follows })
      });
    else if (a.node_id) {
      from.set(a.node_id, { subject: 'device', id: a.node_id, name: devices.find((d) => d.id === a.node_id).name });
    } else from.set(a.subject, { subject: a.subject });
  }
  return {
    access: [...from.values()],
    covers: (id) => rows.some((a) => !a.node_id || a.node_id === id),
    /** The hours to tell of a device that every access of its closes at this hour, or null. */
    waits: (id) => {
      const own = rows.filter((a) => !a.node_id || a.node_id === id);
      return own.length > 0 && own.every((a) => a.outside_hours) ? withHours(own[0]).hours : null;
    }
  };
}

/** Whether rules close part of a whole home network to a device that is let in. */
async function partlyClosed(organizationId, service, id) {
  if (!service.lan_network || !id) return false;
  const home = (await WholeNetwork.planOf(organizationId)).find((n) => n.id === service.id);
  return home?.clients.get(id)?.rules?.length > 0;
}

/** What keeps a device out although it has an access, or null. That it or the computer is held is said where they are. */
async function closerOf(organizationId, service, waits, sight) {
  const ServiceAccess = require('./ServiceAccess');
  const reach = await ServiceAccess.reachOf(organizationId, [service], { sight });
  return (id) => {
    if (id === service.node_id) return null; // The program is on that very device.
    const through = reach(service, { subject: 'device', node_id: id });
    if (through.kept_out_by_rule) return { reason: 'rule', rule: through.kept_out_by_rule };
    if (through.other_subnet) return { reason: 'subnet' };
    if (through.outdated?.length > 0) return { reason: 'outdated', outdated: through.outdated };
    if (waits(id)) return { reason: 'hours', hours: waits(id) };
    return null;
  };
}

async function find(organizationId, serviceId, personId, { sight }) {
  const pool = getPgPool();
  const { wakeState } = require('./ServiceAccess');
  const { rows } = await pool.query(
    `SELECT s.id, s.node_id, s.protocol, s.port, s.lan_host, s.lan_network, s.mapped_network, s.wake, s.lan_wakes,
            n.overlay_ipv4 AS address, n.node_capabilities AS device_capabilities
       FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = $1 AND s.organization_id = $2 AND NOT ${hiddenNode('n', '$3')}`,
    [serviceId, organizationId, sight]
  );
  const service = rows[0];
  if (!service) throw refuse(404, 'no_such_service', 'no such service');
  if (!(await require('./DevicePersonService').isMember(organizationId, personId))) {
    throw refuse(404, 'no_such_person', 'no such person in the organisation');
  }
  const person = await pool.query('SELECT id, username AS name FROM users WHERE id = $1', [personId]);

  const devices = await devicesOf(organizationId, personId, sight);
  const { access, covers, waits } = await accessOf(serviceId, personId, devices);
  const closer = access.length > 0 ? await closerOf(organizationId, service, waits, sight) : () => null;
  // The way is that of the device that gets furthest: one with an access, not held, connected, that nothing closes.
  const ways = devices
    .map((d) => ({ device: d, closed: covers(d.id) ? closer(d.id) : null }))
    .map((w) => ({ ...w, far: [covers(w.device.id), !w.device.held, w.device.connected, !w.closed] }))
    .sort((a, b) => {
      const at = a.far.findIndex((yes, i) => yes !== b.far[i]);
      return at < 0 ? 0 : a.far[at] ? -1 : 1;
    });
  const way = ways[0];
  const allowed = access.length > 0 && !way?.closed;
  return {
    device: !way ? 'unknown' : way.device.connected ? 'connected' : 'away',
    allowed,
    person: person.rows[0],
    devices,
    via: way?.device.id ?? null,
    access,
    ...way?.closed,
    ...(allowed && (await partlyClosed(organizationId, service, way?.device.id)) && { partly: true }),
    computer: {
      id: service.node_id,
      // What is asked is a thing beside the computer, and whether the computer can wake it (ADR 0073).
      ...(service.lan_host && { beside: true }),
      ...(service.lan_host &&
        wakeState(service) === 'ready' &&
        service.device_capabilities.includes(require('./HomeNetwork').WAKE_NOW_CAPABILITY) && { wakes: true })
    }
  };
}

module.exports = { find, personOf, heardOf };
