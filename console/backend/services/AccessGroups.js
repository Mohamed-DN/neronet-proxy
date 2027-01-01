/**
 * Groups of people and devices (ADR 0082), for the lists of services and for either end of a rule.
 *
 * A group is worked out here, on the server, into addresses; nodes never hear of one. A person in it stands for their
 * devices, and which those are depends on what is asked:
 *
 *   allow   the devices that are surely theirs, as for a service (DevicePersonService.peopleOf).
 *   block   every device that may be theirs: also one they share, signed out of, only added, or have with a blocked
 *           account. Otherwise whoever is kept out could leave the group by signing out.
 */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const { hiddenNode } = require('./HiddenGroups');

const DEFAULT_ORG = 'org-default';
const MAX_GROUPS = 100;
const MAX_MEMBERS = 200;
/** What one group may come to when somebody is added. Devices that join later by themselves are never left out. */
const MAX_DEVICES = 500;

const ENDS = ['source', 'destination'];
/** Beside a group a rule stores the range that is safe for its action: see migration 130. */
const rangeBeside = (action) => (String(action).toUpperCase() === 'ACCEPT' ? '100.64.0.0/32' : '0.0.0.0/0');

const newId = (prefix) => `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
const refuse = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

// --- What a group comes to ----------------------------------------------------

/** Read several things as they were at one moment. With a client the caller has a transaction of its own. */
async function atOneMoment(client, read) {
  if (client) return read(client);
  const own = await getPgPool().connect();
  try {
    await own.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await read(own);
  } finally {
    await own.query('ROLLBACK').catch(() => {});
    own.release();
  }
}

/** Map(group id -> { allow, block: addresses; nodes: the ids behind allow }). A group that is not there is empty. */
async function devicesOf(organizationId, groupIds, client = getPgPool()) {
  const groups = new Map(groupIds.map((id) => [id, { allow: new Set(), block: new Set(), nodes: new Set() }]));
  const { rows: members } = await client.query(
    `SELECT m.group_id, m.user_id, m.node_id FROM access_group_everybody m JOIN access_groups g ON g.id = m.group_id
      WHERE m.group_id = ANY($1) AND g.organization_id = $2`,
    [groupIds, organizationId]
  );
  if (members.length === 0) return groups;
  const { rows: nodes } = await client.query(
    `SELECT n.id, n.overlay_ipv4 AS address, n.user_id, n.person_user_id,
            ARRAY(SELECT DISTINCT s.user_id FROM app_sessions s WHERE s.node_id = n.id) AS sessions
       FROM nodes n WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND n.overlay_ipv4 IS NOT NULL`,
    [organizationId]
  );
  const people = await require('./DevicePersonService').peopleOf(organizationId, client);
  const [ofDevice, ofPerson] = ['node_id', 'user_id'].map((key) => {
    const known = new Map();
    for (const m of members) if (m[key]) known.set(m[key], [...(known.get(m[key]) || []), m.group_id]);
    return (id) => known.get(id) || [];
  });
  for (const node of nodes) {
    const address = String(node.address).split('/')[0];
    const named = ofDevice(node.id);
    for (const id of [...named, ...ofPerson(people.get(node.id)?.person_id)]) {
      groups.get(id).allow.add(address);
      groups.get(id).nodes.add(node.id);
      groups.get(id).block.add(address);
    }
    for (const person of new Set([node.user_id, node.person_user_id, ...node.sessions])) {
      for (const id of ofPerson(person)) groups.get(id).block.add(address);
    }
  }
  return groups;
}

const groupsOf = (rules) => [...new Set(rules.flatMap((r) => ENDS.map((end) => r[`${end}_group_id`]).filter(Boolean)))];

/**
 * A rule with a group has no range to read. What stands in the database beside the group is for programs that know no
 * groups, and a reader that forgot them has to fail: a missing range would mean everything.
 */
function withoutRange(rule) {
  const out = { ...rule };
  for (const end of ENDS) {
    if (!out[`${end}_group_id`]) continue;
    delete out[`${end}_cidr`];
    Object.defineProperty(out, `${end}_cidr`, {
      enumerable: false,
      get() {
        throw new Error(`the ${end} of rule ${out.id} is a group: ask AclEngine.covers`);
      }
    });
  }
  return out;
}

/** Rules of one organisation, those with a group ready for AclEngine.covers. A group of another one is refused. */
async function withMembers(rules, organizationId, client = getPgPool()) {
  const ids = groupsOf(rules);
  if (ids.length === 0) return rules;
  const { rows: names } = await client.query(
    'SELECT id, name FROM access_groups WHERE id = ANY($1) AND organization_id = $2',
    [ids, organizationId]
  );
  const known = new Map(names.map((g) => [g.id, g]));
  if (ids.some((id) => !known.has(id))) throw refuse(400, 'no_such_group', 'no such group in the organisation');
  const devices = await devicesOf(organizationId, ids, client);
  return rules.map((rule) => {
    if (groupsOf([rule]).length === 0) return rule;
    const out = withoutRange(rule);
    for (const end of ENDS) {
      const id = out[`${end}_group_id`];
      if (id) Object.assign(out, { [`${end}_group`]: known.get(id), [`${end}_members`]: devices.get(id) });
    }
    return out;
  });
}

/** Rules as they are shown, with the names of their groups and nothing of who is in them. */
async function withNames(rules) {
  const ids = groupsOf(rules);
  if (ids.length === 0) return rules;
  const { rows } = await getPgPool().query('SELECT id, name, follows FROM access_groups WHERE id = ANY($1)', [ids]);
  const known = new Map(rows.map(({ follows, ...g }) => [g.id, { ...g, ...(follows && { follows }) }]));
  return rules.map((rule) => {
    if (groupsOf([rule]).length === 0) return rule;
    const out = withoutRange(rule);
    for (const end of ENDS) {
      if (out[`${end}_group_id`]) out[`${end}_group`] = known.get(out[`${end}_group_id`]);
    }
    return out;
  });
}

// --- Keeping them ---------------------------------------------------------------

async function requireGroup(client, organizationId, groupId, { lock = true } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM access_groups WHERE id = $1 AND organization_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
    [groupId, organizationId]
  );
  if (rows.length === 0) throw refuse(404, 'no_such_group', 'no such group');
  return rows[0];
}

/** What uses a group. A service on a device the caller may not know of is only said to be there. */
async function usesOf(client, organizationId, groupIds, sight) {
  const { rows: services } = await client.query(
    `SELECT DISTINCT g.group_id, s.id, s.name, ${hiddenNode('n', '$2')} AS hidden
       FROM service_grants g JOIN services s ON s.id = g.service_id JOIN nodes n ON n.id = s.node_id
      WHERE g.group_id = ANY($1) ORDER BY s.name, s.id`,
    [groupIds, sight]
  );
  const { rows: rules } = await client.query(
    `SELECT id, description, action, enabled, source_group_id, destination_group_id FROM acl_rules
      WHERE organization_id = $2 AND (source_group_id = ANY($1) OR destination_group_id = ANY($1)) ORDER BY priority, id`,
    [groupIds, organizationId]
  );
  return (id) => {
    const used = services.filter((s) => s.group_id === id);
    const seen = used.filter((s) => !s.hidden);
    return {
      services: seen.map((s) => ({ id: s.id, name: s.name })),
      rules: rules
        .filter((r) => r.source_group_id === id || r.destination_group_id === id)
        .map(({ id: rule, description, action, enabled }) => ({ id: rule, description, action, enabled })),
      unseen: used.length > seen.length
    };
  };
}

/** Names for who reads them elsewhere; the pages have their own words for these two. */
const FOLLOW = { admins: 'Administrators', users: 'All users' };

/** The two groups that follow the roles are there from the first look on, beside one that has the name already. */
async function addRoleGroups(organizationId) {
  const pool = getPgPool();
  const { rows } = await pool.query(
    'SELECT follows FROM access_groups WHERE organization_id = $1 AND follows IS NOT NULL',
    [organizationId]
  );
  for (const [follows, name] of Object.entries(FOLLOW)) {
    if (rows.some((g) => g.follows === follows)) continue;
    for (const free of [name, `${name} (role)`, `${name} ${crypto.randomBytes(3).toString('hex')}`]) {
      const { rowCount } = await pool.query(
        `INSERT INTO access_groups (id, organization_id, name, follows)
         SELECT $1, o.id, $3, $4 FROM organizations o WHERE o.id = $2 AND o.destroyed_at IS NULL
         ON CONFLICT DO NOTHING`,
        [newId('agr'), organizationId, free, follows]
      );
      if (rowCount > 0) break;
      const there = await pool.query('SELECT 1 FROM access_groups WHERE organization_id = $1 AND follows = $2', [
        organizationId,
        follows
      ]);
      if (there.rowCount > 0) break;
    }
  }
}

/** Every group with who is in it. Devices of hidden sub-networks are left out for who may not see them, uncounted. */
async function list(organizationId, { sight }) {
  const pool = getPgPool();
  await addRoleGroups(organizationId);
  const { rows: groups } = await pool.query(
    'SELECT id, name, description, created_at, provider_group, follows FROM access_groups WHERE organization_id = $1 ORDER BY follows NULLS FIRST, LOWER(name), id',
    [organizationId]
  );
  const ids = groups.map((g) => g.id);
  const { rows: members } = await pool.query(
    `SELECT m.id, m.group_id, m.user_id, m.node_id, u.username, n.name AS device_name
       FROM access_group_everybody m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN nodes n ON n.id = m.node_id
      WHERE m.group_id = ANY($1) AND (n.id IS NULL OR NOT ${hiddenNode('n', '$2')})
      ORDER BY m.user_id IS NULL, LOWER(COALESCE(u.username, n.name)), m.id`,
    [ids, sight]
  );
  const people = await require('./DevicePersonService').peopleOf(organizationId);
  const { rows: secret } = await pool.query(
    `SELECT n.id FROM nodes n WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1 AND ${hiddenNode('n', '$2')}`,
    [organizationId, sight]
  );
  const unseen = new Set(secret.map((n) => n.id));
  const devices = new Map();
  for (const [node, { person_id: person }] of people) {
    if (!unseen.has(node)) devices.set(person, (devices.get(person) || 0) + 1);
  }
  const uses = await usesOf(pool, organizationId, ids, sight);
  const provider = await require('./ProviderGroups').stateOf(organizationId);
  return groups.map(({ provider_group: from, ...group }) => ({
    ...group,
    provider: provider(from),
    members: members
      .filter((m) => m.group_id === group.id)
      .map((m) =>
        m.user_id
          ? { id: m.id, user_id: m.user_id, name: m.username, devices: devices.get(m.user_id) || 0 }
          : { id: m.id, node_id: m.node_id, name: m.device_name }
      ),
    uses: uses(group.id)
  }));
}

async function nameIsFree(client, organizationId, name, exceptId = '') {
  const { rowCount } = await client.query(
    'SELECT 1 FROM access_groups WHERE organization_id = $1 AND LOWER(name) = LOWER($2) AND id <> $3',
    [organizationId, name, exceptId]
  );
  if (rowCount > 0) throw refuse(409, 'name_taken', 'another group has this name');
}

/**
 * What is new in a group, or undefined when it was there. `hidden`: not for everybody's eyes, so the audit trail does not
 * name it, whoever put it in: its readers are others.
 */
async function putIn(client, group, { user_id: userId = null, node_id: nodeId = null }, { actorId, sight }) {
  const org = group.organization_id;
  let member;
  if (userId) {
    if (!(await require('./DevicePersonService').isMember(org, userId, client))) {
      throw refuse(404, 'no_such_person', 'no such person in the organisation');
    }
    const { rows } = await client.query('SELECT username AS name FROM users WHERE id = $1', [userId]);
    member = { name: rows[0].name, hidden: false };
  } else {
    const { rows } = await client.query(
      `SELECT n.name, ${hiddenNode('n')} AS hidden, ${hiddenNode('n', '$3')} AS unseen,
              n.pass_ends_at IS NOT NULL AS pass
         FROM nodes n
        WHERE n.id = $1 AND COALESCE(n.organization_id, '${DEFAULT_ORG}') = $2 AND n.overlay_ipv4 IS NOT NULL FOR UPDATE OF n`,
      [nodeId, org, sight]
    );
    if (rows.length === 0 || rows[0].unseen) throw refuse(404, 'no_such_device', 'no such device');
    if (rows[0].pass) throw require('./Passes').isAPass();
    member = { name: rows[0].name, hidden: rows[0].hidden };
  }
  const { rows: added } = await client.query(
    `INSERT INTO access_group_members (id, group_id, user_id, node_id, added_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (group_id, user_id, node_id) DO NOTHING RETURNING id, user_id, node_id`,
    [newId('agm'), group.id, userId, nodeId, actorId]
  );
  return added[0] && { ...added[0], ...member };
}

/** Counted without what the caller may not know of: a refusal that came early would say that something is there. */
async function refuseTooMany(client, group, sight) {
  const { rows } = await client.query(
    `SELECT COUNT(*)::int AS n FROM access_group_members m LEFT JOIN nodes n ON n.id = m.node_id
      WHERE m.group_id = $1 AND (n.id IS NULL OR NOT ${hiddenNode('n', '$2')})`,
    [group.id, sight]
  );
  if (rows[0].n > MAX_MEMBERS) throw refuse(409, 'too_many_members', `at most ${MAX_MEMBERS} in one group`);
  const addresses = [...(await devicesOf(group.organization_id, [group.id], client)).get(group.id).block];
  const { rows: seen } = await client.query(
    `SELECT COUNT(*)::int AS n FROM nodes n WHERE COALESCE(n.organization_id, '${DEFAULT_ORG}') = $1
        AND n.overlay_ipv4 = ANY($2) AND NOT ${hiddenNode('n', '$3')}`,
    [group.organization_id, addresses, sight]
  );
  if (seen[0].n > MAX_DEVICES) throw refuse(409, 'group_too_large', `at most ${MAX_DEVICES} devices in one group`);
}

const change = (...args) => require('./ServiceAccess').change(...args);
const { shown } = require('../utils/products');

async function create(organizationId, { name, description, members }, actor) {
  return change(organizationId, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('access-groups'), hashtext($1))", [organizationId]);
    const count = await client.query(
      'SELECT COUNT(*)::int AS n FROM access_groups WHERE organization_id = $1 AND follows IS NULL',
      [organizationId]
    );
    if (count.rows[0].n >= MAX_GROUPS) throw refuse(409, 'too_many_groups', `at most ${MAX_GROUPS} groups`);
    await nameIsFree(client, organizationId, name);
    const { rows } = await client.query(
      `INSERT INTO access_groups (id, organization_id, name, description, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [newId('agr'), organizationId, name, description, actor.actorId]
    );
    const added = [];
    for (const member of members) added.push(await putIn(client, rows[0], member, actor));
    await refuseTooMany(client, rows[0], actor.sight);
    return { group: rows[0], added: added.filter(Boolean) };
  });
}

async function rename(organizationId, groupId, fields) {
  return change(
    organizationId,
    async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('access-groups'), hashtext($1))", [organizationId]);
      const before = await requireGroup(client, organizationId, groupId);
      refuseFollowing(before);
      if (fields.name !== undefined) await nameIsFree(client, organizationId, fields.name, groupId);
      const next = { ...before, ...fields };
      const { rows } = await client.query(
        'UPDATE access_groups SET name = $2, description = $3, updated_at = NOW() WHERE id = $1 RETURNING *',
        [groupId, next.name, next.description]
      );
      return { before, after: rows[0] };
    },
    { opensOrCloses: false }
  );
}

async function remove(organizationId, groupId, { sight }) {
  return change(organizationId, async (client) => {
    const group = await requireGroup(client, organizationId, groupId);
    refuseFollowing(group);
    const uses = (await usesOf(client, organizationId, [groupId], sight))(groupId);
    if (uses.services.length + uses.rules.length > 0 || uses.unseen) {
      throw refuse(409, 'group_in_use', 'the group is in use', { uses });
    }
    await client.query('DELETE FROM access_groups WHERE id = $1', [groupId]);
    return group;
  });
}

/** A group that follows a role stays what it is: who is in it is decided with the role (ADR 0106). */
function refuseFollowing(group) {
  if (group.follows) throw refuse(409, 'group_follows_role', 'the group follows a role');
}

/** Who is in a group from NeroID is decided there (ADR 0089). */
function refuseFilled(group) {
  refuseFollowing(group);
  if (group.provider_group) throw refuse(409, 'group_from_provider', shown('the group is filled from NeroID'));
}

async function add(client, organizationId, groupId, members, actor) {
  const group = await requireGroup(client, organizationId, groupId);
  refuseFilled(group);
  const added = [];
  for (const member of members) added.push(await putIn(client, group, member, actor));
  await refuseTooMany(client, group, actor.sight);
  return { group, added: added.filter(Boolean) };
}

async function takeOut(client, organizationId, groupId, memberId, { sight }) {
  const group = await requireGroup(client, organizationId, groupId);
  refuseFilled(group);
  const { rows } = await client.query(
    `SELECT m.id, m.user_id, m.node_id, COALESCE(u.username, n.name) AS name,
            n.id IS NOT NULL AND ${hiddenNode('n')} AS hidden, n.id IS NOT NULL AND ${hiddenNode('n', '$3')} AS unseen
       FROM access_group_members m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN nodes n ON n.id = m.node_id
      WHERE m.id = $1 AND m.group_id = $2`,
    [memberId, groupId, sight]
  );
  if (rows.length === 0 || rows[0].unseen) throw refuse(404, 'no_such_member', 'not in this group');
  await client.query('DELETE FROM access_group_members WHERE id = $1', [memberId]);
  return { group, removed: rows[0] };
}

const addMembers = (organizationId, groupId, members, actor) =>
  change(organizationId, (client) => add(client, organizationId, groupId, members, actor));
const removeMember = (organizationId, groupId, memberId, actor) =>
  change(organizationId, (client) => takeOut(client, organizationId, groupId, memberId, actor));

/**
 * What a change of the members would open and close, by device: made, looked at and undone. Whoever comes out of a group
 * that a rule blocks reaches what it kept from them, and that is told here before it happens.
 */
async function preview(organizationId, groupId, { add: members = [], remove: memberId = null }, actor, options) {
  const AclEngine = require('./AclEngine');
  const defaultPolicy = await require('./AclPolicyGuard').defaultPolicyOf(organizationId);
  const client = await getPgPool().connect();
  const sides = [];
  try {
    await client.query('BEGIN');
    sides.push(await AclEngine.listRules(organizationId, client));
    if (members.length > 0) await add(client, organizationId, groupId, members, actor);
    if (memberId) await takeOut(client, organizationId, groupId, memberId, actor);
    sides.push(await AclEngine.listRules(organizationId, client));
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
  const [before, after] = sides.map((rules) => ({ rules, defaultPolicy }));
  return require('./AclImpact').compare({
    organizationId,
    sight: actor.sight,
    before,
    after,
    ...options
  });
}

/** The groups through which a service still lets in, now or at other hours, whose own entry was taken out. */
async function stillLetIn(client, serviceId, { user_id: userId, node_id: nodeId }) {
  if (!userId && !nodeId) return [];
  const { rows } = await client.query(
    `SELECT DISTINCT g.id, g.name FROM service_admissions_all a JOIN access_groups g ON g.id = a.group_id
      WHERE a.service_id = $1 AND (a.user_id = $2 OR a.node_id = $3) ORDER BY g.name`,
    [serviceId, userId, nodeId]
  );
  return rows;
}

/** The groups that keep a person from something: whoever leaves the organisation leaves these too, and comes back free. */
async function blockingGroupsOf(client, organizationId, userId) {
  const { rows } = await client.query(
    `SELECT DISTINCT g.id, g.name FROM access_group_members m JOIN access_groups g ON g.id = m.group_id
       JOIN acl_rules r ON g.id IN (r.source_group_id, r.destination_group_id) AND r.action = 'DROP' AND r.enabled
      WHERE m.user_id = $1 AND g.organization_id = $2 ORDER BY g.name`,
    [userId, organizationId]
  );
  return rows;
}

/** Who gets a space is approved one by one, with a size: a group in the list of a file server would open the way to all. */
async function refuseWithSpaces(client, serviceId) {
  const { rows } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM space_providers WHERE service_id = $1) AS spaces,
            EXISTS (SELECT 1 FROM service_grants WHERE service_id = $1 AND subject = 'group') AS groups`,
    [serviceId]
  );
  if (rows[0].spaces && rows[0].groups) {
    throw refuse(409, 'group_with_spaces', 'a file server with spaces lets in people one by one, not groups');
  }
}

module.exports = {
  MAX_MEMBERS,
  rangeBeside,
  atOneMoment,
  devicesOf,
  groupsOf,
  withMembers,
  withNames,
  requireGroup,
  refuseFollowing,
  usesOf,
  list,
  create,
  rename,
  remove,
  addMembers,
  removeMember,
  preview,
  stillLetIn,
  blockingGroupsOf,
  refuseWithSpaces
};
