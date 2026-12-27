/**
 * What another program reads with a key (ADR 0084). Fields are only ever added. What is in a hidden sub-network is left out
 * whole, whoever made the key, and no number tells that something is missing.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const AlertService = require('./AlertService');
const ProfileHandshake = require('./ProfileHandshake');
const StorageAlerts = require('./StorageAlerts');
const WholeNetwork = require('./WholeNetwork');
const { nodeVisibility } = require('./FleetVisibility');

const KINDS = { EXIT_BRIDGE: 'exit', HYBRID: 'exit', RELAY: 'relay' };

async function devices(organizationId) {
  const seen = nodeVisibility('standard', { organizationId });
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.name, n.role, n.device_kind, n.is_quarantined, n.last_heartbeat, n.last_handshake_at
       FROM nodes n ${seen.join} WHERE ${seen.where} AND n.admission_hold IS NULL ORDER BY LOWER(n.name), n.id`,
    seen.params
  );
  const heard = await WholeNetwork.lastHeard(rows);
  const connected = (n) =>
    n.device_kind === 'profile'
      ? ProfileHandshake.status(n.last_handshake_at) === 'connected'
      : Date.now() - heard.get(n.id) < WholeNetwork.GONE_AFTER_MS;
  return rows.map((n) => ({
    id: n.id,
    name: n.name,
    kind: n.device_kind === 'profile' ? 'profile' : (KINDS[n.role] ?? 'device'),
    connected: !n.is_quarantined && connected(n)
  }));
}

/** Whether a service answers is known only of what a device opens in its home network. Null where nobody looks. */
async function services(organizationId) {
  const seen = nodeVisibility('standard', {}, 1);
  const { rows } = await getPgPool().query(
    `SELECT s.id, s.name, s.lan_host IS NOT NULL AS at_home, s.lan_state, n.is_quarantined, n.last_heartbeat,
            n.id AS node_id
       FROM services s JOIN nodes n ON n.id = s.node_id ${seen.join}
      WHERE s.organization_id = $1 AND ${seen.where} ORDER BY LOWER(s.name), s.id`,
    [organizationId]
  );
  const heard = await WholeNetwork.lastHeard(rows.map((s) => ({ id: s.node_id, last_heartbeat: s.last_heartbeat })));
  const answers = (s) => {
    // What a device said before it went away says nothing about now.
    const on = !s.is_quarantined && Date.now() - heard.get(s.node_id) < WholeNetwork.GONE_AFTER_MS;
    if (!s.at_home || !on || !s.lan_state) return null;
    return s.lan_state === 'answers';
  };
  return rows.map((s) => ({ id: s.id, name: s.name, answers: answers(s) }));
}

/** The same for as long as the alert is the same, and nothing in it can be read. */
const idOf = (...parts) =>
  `alert-${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`;

/** A file server gives the time of a problem in seconds. A program always gets the one form. */
const timeOf = (since) => {
  const at = new Date(typeof since === 'number' ? since * 1000 : (since ?? NaN));
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

const kindOf = (code) => (String(code).startsWith('backup-') ? 'backups' : 'disks');

/** Open alerts about devices, services, disks and backups. Nothing about people, sign-ins or the switch that erases. */
async function alerts(organizationId) {
  const known = await AlertService.silenceIsKnown();
  const [silent, pages, storage] = await Promise.all([
    getPgPool().query(
      `SELECT n.id, n.name, n.last_heartbeat AS since FROM nodes n
        WHERE $1 AND COALESCE(n.organization_id, 'org-default') = $3 AND ${AlertService.SILENT_DEVICE}`,
      [known, AlertService.EXIT_ROLES, organizationId]
    ),
    getPgPool().query(
      `SELECT s.id, s.name, s.page_seen_key AS seen
         FROM services s JOIN nodes n ON n.id = s.node_id JOIN organizations o ON o.id = s.organization_id
        WHERE s.organization_id = $1 AND ${AlertService.CLOSED_PAGE}`,
      [organizationId]
    ),
    StorageAlerts.list(organizationId, { seesHidden: false, forProgram: true })
  ]);
  const found = [
    ...silent.rows.map((n) => ({
      id: idOf('silent', n.id),
      kind: 'devices',
      since: timeOf(n.since),
      about: { type: 'device', id: n.id, name: n.name }
    })),
    ...pages.rows.map((s) => ({
      id: idOf('page', s.id, s.seen),
      kind: 'services',
      since: null,
      about: { type: 'service', id: s.id, name: s.name }
    }))
  ];
  // A device and the program beside a file server can both tell of one server: what both say is one alert.
  const told = new Set();
  for (const s of storage.servers) {
    const about = {
      type: s.node_id ? 'device' : 'file_server',
      id: s.node_id ?? s.provider_id,
      name: s.device_name
    };
    if (s.state === 'silent' && known) {
      found.push({ id: idOf('storage-silent', about.id, s.server), kind: 'disks', since: timeOf(s.heard_at), about });
    }
    for (const one of s.open) {
      const same = JSON.stringify([s.server, one.code, one.subject, one.since]);
      if (one.severity === 'notice' || told.has(same)) continue;
      told.add(same);
      found.push({
        id: idOf('storage', about.id, s.server, one.code, one.subject),
        kind: kindOf(one.code),
        since: timeOf(one.since),
        about
      });
    }
  }
  return found;
}

module.exports = { devices, services, alerts };
