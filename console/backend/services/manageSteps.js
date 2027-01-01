/**
 * What a key can prepare (ADR 0108). Each step checks what was asked with the checks of the console, does it with the
 * services of the console inside the transaction of the whole list, and says what it does in words of the server:
 * `shown` is all that the page tells whoever approves, and it is worked out from the database, never from the program.
 *
 * It is worked out twice, when the list is prepared and when it is done, and has to be the same. So nothing may stand in
 * it that changes by itself, as a state or a time of now; and everything must that decides who gets where: ids, names,
 * addresses, ports, and who is in a group.
 */
const AccessGroups = require('./AccessGroups');
const ServiceAccess = require('./ServiceAccess');
const ServiceNames = require('./ServiceNames');
const { NONE, hiddenNode } = require('./HiddenGroups');
const { fieldsOf: groupFieldsOf, idOf, membersOf } = require('./groupFields');
const { NOT_FREE, isNameTaken, lockNames, parseDeviceName } = require('../utils/deviceName');
const { CHECKS, bad, checked, grantsOf, grantState, newServiceOf, serviceState } = require('./serviceFields');

const RENAMED_DAYS = 30;
const refuse = (status, code, message) => Object.assign(new Error(message), { status, code });

// --- What a page tells ------------------------------------------------------------

/** The name that `id` had before the first change of these days. */
const firstName = (id) =>
  `SELECT before FROM manage_renames WHERE target_id = ${id} AND at > NOW() - INTERVAL '${RENAMED_DAYS} days' ORDER BY at LIMIT 1`;
const differs = (before, name) => (before && before !== name ? { was: before } : {});

/** What something was called before a key gave it another name lately. */
async function wasCalled(client, id, name) {
  const { rows } = await client.query(firstName('$1'), [id]);
  return differs(rows[0]?.before, name);
}

async function renamed(client, organizationId, id, before, after) {
  if (before === after) return;
  await client.query(`DELETE FROM manage_renames WHERE at < NOW() - INTERVAL '${RENAMED_DAYS} days'`);
  await client.query('INSERT INTO manage_renames (organization_id, target_id, before) VALUES ($1, $2, $3)', [
    organizationId,
    id,
    before
  ]);
}

/** A device, for somebody who has opened nothing hidden. */
async function deviceOf(client, organizationId, id, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT n.id, n.name, n.overlay_ipv4, n.pass_ends_at, u.username AS owner, n.user_id, n.person_user_id
       FROM nodes n LEFT JOIN users u ON u.id = n.user_id
      WHERE n.id = $1 AND COALESCE(n.organization_id, 'org-default') = $2 AND NOT ${hiddenNode('n', '$3')}
      ${lock ? 'FOR UPDATE OF n' : ''}`,
    [id, organizationId, NONE]
  );
  if (!rows[0]) throw refuse(404, 'no_such_device', 'no such device');
  return rows[0];
}

const asDevice = ({ id, name, overlay_ipv4: address, owner }, was) => ({
  id,
  name,
  address: address && String(address).split('/')[0],
  owner,
  ...was
});
const deviceShown = async (client, device) => asDevice(device, await wasCalled(client, device.id, device.name));

/** A device tells in a group what it tells everywhere: a name alone can read like that of a person. One question for all. */
const MEMBERS = `SELECT m.user_id, u.username, n.id, n.name, n.overlay_ipv4, o.username AS owner, (${firstName('n.id')}) AS before
  FROM access_group_everybody m LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN nodes n ON n.id = m.node_id LEFT JOIN users o ON o.id = n.user_id
 WHERE m.group_id = $1 AND (n.id IS NULL OR NOT ${hiddenNode('n', '$2')})
 ORDER BY m.user_id IS NULL, LOWER(COALESCE(u.username, n.name)), m.user_id, m.node_id`;

async function groupShown(client, { id, name, description, follows, provider_group: provider }) {
  const { rows } = await client.query(MEMBERS, [id, NONE]);
  const members = rows.map(({ user_id, username, before, ...node }) => {
    if (user_id) return { user_id, name: username };
    const { id: node_id, ...device } = asDevice(node, differs(before, node.name));
    return { node_id, ...device };
  });
  return {
    id,
    name,
    ...(description && { description }),
    ...(follows && { follows }),
    ...(provider && { from_provider: true }),
    members
  };
}

/** Who an access lets in, and until when. */
async function accessShown(
  client,
  organizationId,
  { subject, user_id, node_id, group_id, minutes, expires_at, hours }
) {
  const who = { subject };
  if (subject === 'user') {
    const { rows } = await client.query(
      `SELECT u.id, u.username AS name, m.role FROM users u LEFT JOIN memberships m ON m.user_id = u.id AND m.organization_id = $2
        WHERE u.id = $1`,
      [user_id, organizationId]
    );
    who.user = rows[0];
  }
  if (subject === 'device') who.device = await deviceShown(client, await deviceOf(client, organizationId, node_id));
  if (subject === 'group') {
    const group = await AccessGroups.requireGroup(client, organizationId, group_id, { lock: false });
    who.group = await groupShown(client, group);
  }
  return {
    ...who,
    ...(minutes === undefined ? { expires_at: expires_at ?? null } : { minutes }),
    hours: hours ?? null
  };
}

/** An access as it was asked for. Its end is told as the time it is given for: the clock starts with the approval. */
const askedFor = ({ subject, id, minutes, hours }) => ({
  subject,
  user_id: subject === 'user' ? id : null,
  node_id: subject === 'device' ? id : null,
  group_id: subject === 'group' ? id : null,
  minutes,
  hours
});

async function accessOf(client, organizationId, serviceId) {
  const { rows } = await client.query(
    `SELECT g.* FROM service_grants g LEFT JOIN nodes n ON n.id = g.node_id
      WHERE g.service_id = $1 AND (n.id IS NULL OR NOT ${hiddenNode('n', '$2')}) ORDER BY g.subject, g.id`,
    [serviceId, NONE]
  );
  const shown = [];
  for (const row of rows) shown.push(await accessShown(client, organizationId, ServiceAccess.withHours(row)));
  return shown;
}

/** A service with where it is: the page shows the address beside the name, because a name can be given to anything. */
async function serviceShown(client, organizationId, service) {
  const { id, node_id, page_keys, dns_label, ...fields } = serviceState(service);
  const { rows } = await client.query('SELECT search_domain, slug AS org_slug FROM organizations WHERE id = $1', [
    organizationId
  ]);
  return {
    id,
    ...fields,
    ...(dns_label && { host: ServiceNames.fullName(dns_label, rows[0]) }),
    ...(await wasCalled(client, id, service.name)),
    device: await deviceShown(client, await deviceOf(client, organizationId, node_id))
  };
}

async function serviceOf(client, organizationId, id) {
  const { rows } = await client.query(
    `SELECT s.* FROM services s JOIN nodes n ON n.id = s.node_id
      WHERE s.id = $1 AND s.organization_id = $2 AND NOT ${hiddenNode('n', '$3')}`,
    [id, organizationId, NONE]
  );
  if (!rows[0]) throw refuse(404, 'no_such_service', 'no such service');
  return rows[0];
}

/** Of what is made only now the id is another one each time. */
const withoutId = ({ id, ...rest }) => rest;
const needId = (value, name) => {
  if (!idOf(value)) throw bad(`${name} is required`);
  return value;
};
const only = (step, allowed) => {
  const other = Object.keys(step).find((key) => key !== 'do' && !allowed.includes(key));
  if (other) throw bad(`this step takes no ${/^[a-z_]{1,32}$/.test(other) ? other : 'such field'}`);
};

// --- The steps ------------------------------------------------------------------------

const SERVICE_FIELDS = Object.keys(CHECKS);

const STEPS = {
  'service.create': {
    area: 'services',
    read(step) {
      only(step, ['node_id', 'access', ...SERVICE_FIELDS]);
      const { access } = newServiceOf(step);
      if (access.some((one) => one.answers)) throw bad('answers is for the console');
      return step;
    },
    async run(client, organizationId, step, actor) {
      const { fields, access } = newServiceOf(step);
      const service = await ServiceAccess.create(organizationId, fields, access, actor);
      const given = [];
      for (const one of access) given.push(await accessShown(client, organizationId, askedFor(one)));
      return {
        shown: { service: withoutId(await serviceShown(client, organizationId, service)), access: given },
        done: { service_id: service.id },
        audit: {
          eventType: 'SERVICE_CREATED',
          targetId: service.id,
          targetType: 'service',
          message: `Service ${service.name} created`,
          metadata: { after: serviceState(service), access }
        }
      };
    }
  },

  'service.update': {
    area: 'services',
    read(step) {
      only(step, ['service_id', ...SERVICE_FIELDS]);
      needId(step.service_id, 'service_id');
      const fields = SERVICE_FIELDS.filter((field) => step[field] !== undefined);
      if (fields.length === 0) throw bad('nothing to change');
      checked(step, fields);
      return step;
    },
    async run(client, organizationId, step, actor) {
      const fields = checked(
        step,
        SERVICE_FIELDS.filter((field) => step[field] !== undefined)
      );
      const was = await serviceShown(client, organizationId, await serviceOf(client, organizationId, step.service_id));
      const { before, after } = await ServiceAccess.update(organizationId, step.service_id, fields, actor);
      await renamed(client, organizationId, after.id, before.name, after.name);
      return {
        shown: {
          before: was,
          service: await serviceShown(client, organizationId, after),
          access: await accessOf(client, organizationId, after.id)
        },
        done: { service_id: after.id },
        audit: {
          eventType: 'SERVICE_UPDATED',
          targetId: after.id,
          targetType: 'service',
          message: `Service ${after.name} updated`,
          metadata: { before: serviceState(before), after: serviceState(after) }
        }
      };
    }
  },

  'service.delete': {
    area: 'services',
    read(step) {
      only(step, ['service_id']);
      needId(step.service_id, 'service_id');
      return step;
    },
    async run(client, organizationId, { service_id: id }, actor) {
      const service = await serviceShown(client, organizationId, await serviceOf(client, organizationId, id));
      const access = await accessOf(client, organizationId, id);
      const removed = await ServiceAccess.remove(organizationId, id, actor);
      return {
        shown: { service, access },
        done: { service_id: id },
        audit: {
          eventType: 'SERVICE_DELETED',
          targetId: id,
          targetType: 'service',
          message: `Service ${removed.name} deleted`,
          metadata: { before: serviceState(removed) }
        }
      };
    }
  },

  'access.give': {
    area: 'services',
    read(step) {
      only(step, ['service_id', 'access']);
      needId(step.service_id, 'service_id');
      if (!Array.isArray(step.access) || step.access.length === 0 || step.access.length > ServiceAccess.MAX_GRANTS) {
        throw bad(`access must be a list of 1 to ${ServiceAccess.MAX_GRANTS}`);
      }
      if (grantsOf(step.access).some((one) => one.answers)) throw bad('answers is for the console');
      return step;
    },
    async run(client, organizationId, step, actor) {
      const wanted = grantsOf(step.access);
      const before = await accessOf(client, organizationId, step.service_id);
      const { service, grants } = await ServiceAccess.grantAll(organizationId, step.service_id, wanted, actor);
      const access = [];
      for (const one of wanted) access.push(await accessShown(client, organizationId, askedFor(one)));
      return {
        shown: { service: await serviceShown(client, organizationId, service), access, before },
        done: { service_id: service.id, access_ids: grants.map((g) => g.id) },
        audit: {
          eventType: 'SERVICE_ACCESS_GRANTED',
          targetId: service.id,
          targetType: 'service',
          message: `Access to the service ${service.name} given`,
          metadata: { after: grants.map(grantState) }
        }
      };
    }
  },

  'access.take': {
    area: 'services',
    read(step) {
      only(step, ['service_id', 'access_id']);
      needId(step.service_id, 'service_id');
      needId(step.access_id, 'access_id');
      return step;
    },
    async run(client, organizationId, step, actor) {
      const at = await serviceShown(client, organizationId, await serviceOf(client, organizationId, step.service_id));
      const { service, grant, still } = await ServiceAccess.withdraw(
        organizationId,
        step.service_id,
        step.access_id,
        actor
      );
      return {
        shown: {
          service: at,
          access: [await accessShown(client, organizationId, ServiceAccess.withHours(grant))],
          still: still.map(({ id, name }) => ({ id, name }))
        },
        free: await touchesNoAdministrator(client, organizationId, grant),
        done: { service_id: service.id },
        audit: {
          eventType: 'SERVICE_ACCESS_WITHDRAWN',
          targetId: service.id,
          targetType: 'service',
          message: `Access to the service ${service.name} withdrawn`,
          metadata: { before: grantState(grant) }
        }
      };
    }
  },

  'device.rename': {
    area: 'devices',
    read(step) {
      only(step, ['node_id', 'name']);
      needId(step.node_id, 'node_id');
      if (!parseDeviceName(step.name)) {
        throw bad('name must be 1 to 64 visible characters, with a letter or a digit', 'invalid_name');
      }
      return step;
    },
    async run(client, organizationId, step) {
      const name = parseDeviceName(step.name);
      await lockNames(client, organizationId);
      const device = await deviceOf(client, organizationId, step.node_id, { lock: true });
      if (device.pass_ends_at) throw require('./Passes').isAPass();
      const before = await deviceShown(client, device);
      if (await isNameTaken(client, { organizationId, name, exceptId: device.id })) {
        throw refuse(409, 'name_in_use', NOT_FREE);
      }
      await client.query('UPDATE nodes SET name = $2, updated_at = NOW() WHERE id = $1', [device.id, name]);
      await renamed(client, organizationId, device.id, device.name, name);
      return {
        shown: { before, device: await deviceShown(client, { ...device, name }) },
        done: { node_id: device.id },
        audit: {
          eventType: 'NODE_RENAMED',
          targetId: device.id,
          targetType: 'node',
          message: `Device ${device.name} renamed to ${name}`,
          metadata: { before: { name: device.name }, after: { name } }
        }
      };
    }
  },

  'group.create': {
    area: 'groups',
    read(step) {
      only(step, ['name', 'description', 'members']);
      if (!groupFieldsOf(step).name) throw bad('name is required', 'invalid_name');
      membersOf(step.members ?? []);
      return step;
    },
    async run(client, organizationId, step, actor) {
      const fields = { description: '', ...groupFieldsOf(step), members: membersOf(step.members ?? []) };
      const { group } = await AccessGroups.create(organizationId, fields, actor);
      return {
        shown: { group: withoutId(await groupShown(client, group)) },
        done: { group_id: group.id },
        audit: {
          eventType: 'ACCESS_GROUP_CREATED',
          targetId: group.id,
          targetType: 'access_group',
          message: `Group ${group.name} created`,
          metadata: { after: { name: group.name, description: group.description }, members: fields.members }
        }
      };
    }
  },

  'group.add': groupStep({
    eventType: 'ACCESS_GROUP_MEMBERS_ADDED',
    fields: ['members'],
    read(step) {
      if (membersOf(step.members).length === 0) throw bad('members is required');
    },
    async change(organizationId, step, actor) {
      const { added } = await AccessGroups.addMembers(organizationId, step.group_id, membersOf(step.members), actor);
      return added.map(({ user_id, node_id }) => user_id ?? node_id);
    },
    says: (name) => `Members added to the group ${name}`
  }),

  'group.take': groupStep({
    eventType: 'ACCESS_GROUP_MEMBER_REMOVED',
    fields: ['member_id'],
    read: (step) => needId(step.member_id, 'member_id'),
    async change(organizationId, step, actor) {
      const { removed } = await AccessGroups.removeMember(organizationId, step.group_id, step.member_id, actor);
      return [removed.user_id ?? removed.node_id];
    },
    says: (name) => `A member removed from the group ${name}`
  }),

  'group.delete': {
    area: 'groups',
    read(step) {
      only(step, ['group_id']);
      needId(step.group_id, 'group_id');
      return step;
    },
    async run(client, organizationId, { group_id: id }, actor) {
      const group = await AccessGroups.requireGroup(client, organizationId, id);
      const shown = { group: await groupShown(client, group) };
      await AccessGroups.remove(organizationId, id, actor);
      return {
        shown,
        done: { group_id: id },
        audit: {
          eventType: 'ACCESS_GROUP_DELETED',
          targetId: id,
          targetType: 'access_group',
          message: `Group ${group.name} deleted`,
          metadata: { before: { name: group.name, description: group.description } }
        }
      };
    }
  }
};

/** A change of who is in a group is a change of everything that names it, so the page tells that too. */
function groupStep({ eventType, fields, read, change, says }) {
  return {
    area: 'groups',
    read(step) {
      only(step, ['group_id', ...fields]);
      needId(step.group_id, 'group_id');
      read(step);
      return step;
    },
    async run(client, organizationId, step, actor) {
      const group = await AccessGroups.requireGroup(client, organizationId, step.group_id);
      const before = await groupShown(client, group);
      const members = await change(organizationId, step, actor);
      const uses = (await AccessGroups.usesOf(client, organizationId, [group.id], NONE))(group.id);
      return {
        shown: { before, group: await groupShown(client, group), uses },
        done: { group_id: group.id },
        audit: {
          eventType,
          targetId: group.id,
          targetType: 'access_group',
          message: says(group.name),
          metadata: { members }
        }
      };
    }
  };
}

/**
 * Whether an access that was taken away was of nobody who runs the organisation: those could lose their way to the console
 * with it. A device of which nobody knows whose it is, and everybody at once, count as theirs.
 */
async function touchesNoAdministrator(client, organizationId, { subject, user_id, node_id, group_id }) {
  let people = [];
  if (subject === 'user') people = [user_id];
  else if (subject === 'device') {
    const { rows } = await client.query(
      `SELECT user_id, person_user_id, ARRAY(SELECT DISTINCT s.user_id FROM app_sessions s WHERE s.node_id = n.id) AS sessions
         FROM nodes n WHERE id = $1`,
      [node_id]
    );
    people = rows.flatMap((n) => [n.user_id, n.person_user_id, ...n.sessions]);
  } else if (subject === 'group') {
    const { rows } = await client.query(
      `SELECT m.user_id FROM access_group_everybody m WHERE m.group_id = $1 AND m.user_id IS NOT NULL
        UNION SELECT unnest(ARRAY[n.user_id, n.person_user_id]) FROM access_group_everybody m JOIN nodes n ON n.id = m.node_id
               WHERE m.group_id = $1
        UNION SELECT s.user_id FROM access_group_everybody m JOIN app_sessions s ON s.node_id = m.node_id WHERE m.group_id = $1`,
      [group_id]
    );
    people = rows.map((r) => r.user_id);
  } else return false;
  const known = people.filter(Boolean);
  if (known.length === 0) return false;
  const { rows } = await client.query('SELECT bool_or(runs_organisation(p, $2)) AS runs FROM unnest($1::varchar[]) p', [
    known,
    organizationId
  ]);
  return !rows[0].runs;
}

module.exports = { STEPS };
