/**
 * What a program reads with a management key (ADR 0108), as an administrator reads it who has opened nothing hidden. Fields
 * are only ever added. No mail address, nothing of how somebody signs in, and of the log no sentence: those quote others.
 */
const { getPgPool } = require('../db/index');
const AccessGroups = require('./AccessGroups');
const AuditReader = require('./AuditReader');
const ConnectAnswers = require('./ConnectAnswers');
const ServiceAccess = require('./ServiceAccess');
const { nodeVisibility } = require('./FleetVisibility');
const { NONE } = require('./HiddenGroups');

const LOG_ENTRIES = 200;
const pick = (from, names) => Object.fromEntries(names.filter((n) => from[n] != null).map((n) => [n, from[n]]));

async function devices(organizationId) {
  const seen = nodeVisibility(NONE, { organizationId });
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.overlay_ipv4, n.is_quarantined AS blocked, n.lan_networks, u.username AS owner, n.user_id AS owner_id
       FROM nodes n LEFT JOIN users u ON u.id = n.user_id ${seen.join} WHERE ${seen.where}`,
    seen.params
  );
  const more = new Map(rows.map((n) => [n.id, n]));
  return (await ConnectAnswers.devices(organizationId)).flatMap((device) => {
    const n = more.get(device.id);
    if (!n) return [];
    return {
      ...device,
      address: n.overlay_ipv4 && String(n.overlay_ipv4).split('/')[0],
      blocked: n.blocked,
      owner: n.owner && { id: n.owner_id, name: n.owner },
      // The networks at home that it opens for services.
      lan_networks: n.lan_networks ?? []
    };
  });
}

const SERVICE = ['id', 'name', 'description', 'kind', 'protocol', 'port', 'requestable', 'host', 'folder', 'dns_label'];
SERVICE.push('lan_host', 'lan_port', 'lan_state', 'home_address', 'wake', 'lan_network', 'mapped_network', 'lan_names');

async function services(organizationId) {
  return (await ServiceAccess.list(organizationId, { sight: NONE })).map((service) => ({
    ...pick(service, SERVICE),
    device: { id: service.node_id, name: service.device_name, address: service.address },
    ...(service.page && { page: { open: service.page.open } }),
    access: service.access.map((one) => ({
      ...pick(one, ['id', 'subject', 'user_id', 'node_id', 'group_id', 'hours', 'outside_hours']),
      name: one.group_name ?? one.username ?? one.device_name ?? null,
      expires_at: one.expires_at
    }))
  }));
}

async function groups(organizationId) {
  return (await AccessGroups.list(organizationId, { sight: NONE })).map((group) => ({
    ...pick(group, ['id', 'name', 'description', 'follows', 'uses']),
    from_provider: Boolean(group.provider),
    members: group.members.map((m) => pick(m, ['id', 'user_id', 'node_id', 'name']))
  }));
}

async function rules(organizationId) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    `SELECT id, priority, source_cidr, source_group_id, destination_cidr, destination_group_id, protocol, port_start, port_end,
            action, description, enabled FROM acl_rules WHERE organization_id = $1 ORDER BY priority, id`,
    [organizationId]
  );
  return (await AccessGroups.withNames(rows)).map((rule) => {
    const end = (name) =>
      rule[`${name}_group_id`] ? { group: rule[`${name}_group`] } : { range: rule[`${name}_cidr`] };
    return {
      ...pick(rule, ['id', 'priority', 'protocol', 'port_start', 'port_end', 'action', 'description', 'enabled']),
      source: end('source'),
      destination: end('destination')
    };
  });
}

async function users(organizationId) {
  const { rows } = await getPgPool().query(
    `SELECT u.id, u.username AS name, m.role, u.status FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = $1 ORDER BY LOWER(u.username), u.id`,
    [organizationId]
  );
  return rows;
}

const alerts = ConnectAnswers.alerts;

async function log(organizationId) {
  const rows = await AuditReader.read(null, {
    where: 'canonical_version = 3 AND organization_id = $1',
    params: [organizationId],
    order: 'created_at DESC, id DESC',
    limit: LOG_ENTRIES
  });
  return rows.map((r) => ({ at: r.created_at, kind: r.event_type, actor: r.actor_username || 'system' }));
}

module.exports = { devices, services, groups, rules, users, alerts, log };
