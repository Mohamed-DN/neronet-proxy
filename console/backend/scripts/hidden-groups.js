#!/usr/bin/env node
// A hidden group is open to the opening passwords it was opened for (ADR 0098). One that is open to nobody any more is
// given back here, by who runs the server: in the console only who has it open can hand it on.
// Usage: node scripts/hidden-groups.js list
//        node scripts/hidden-groups.js give <group id> <user name>
const { getPgPool, closeDatabase } = require('../db/index');
const EnrollmentService = require('../services/EnrollmentService');
const { giveTo, compartmentOf } = require('../services/HiddenGroups');
const { recordAuditEvent } = require('../utils/audit');

const OPERATOR = 'server operator';
const USAGE = 'usage: node scripts/hidden-groups.js list | give <group id> <user name>';

/** Every hidden group of every organisation, with the people whose opening password opens it. */
async function list() {
  const { rows } = await getPgPool().query(
    `SELECT c.id, c.name, c.organization_id, g.name AS organization,
            (SELECT COUNT(*)::int FROM nodes n WHERE ${compartmentOf('n')} = c.id) AS devices,
            ARRAY(SELECT u.username::text FROM hidden_openings o JOIN users u ON u.hidden_place = o.place
                   WHERE o.compartment_id = c.id ORDER BY u.username) AS people
       FROM compartments c JOIN organizations g ON g.id = c.organization_id
      WHERE c.is_hidden ORDER BY c.organization_id, c.name, c.id`
  );
  return rows;
}

/** Opens a hidden group for the opening password that a person of its organisation has. */
function give(groupId, username) {
  return EnrollmentService.transaction(async (client) => {
    const group = (
      await client.query('SELECT id, organization_id FROM compartments WHERE id = $1 AND is_hidden FOR UPDATE', [
        groupId
      ])
    ).rows[0];
    if (!group) throw new Error('there is no hidden group with this id (see: list)');
    const person = (
      await client.query(
        `SELECT u.id, u.hidden_place,
                EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.organization_id = $2) AS member
           FROM users u WHERE u.username = $1`,
        [username, group.organization_id]
      )
    ).rows[0];
    if (!person) throw new Error('nobody has this user name');
    if (!person.member) throw new Error(`${username} is not a member of the organisation ${group.organization_id}`);
    if (!person.hidden_place) throw new Error(`${username} has no opening password: they set one in the console first`);

    await giveTo(group.organization_id, group.id, person.id, client);
    await recordAuditEvent(client, {
      eventType: 'VAULT_OPENER_ADDED',
      organizationId: group.organization_id,
      severity: 'critical',
      actorUsername: OPERATOR,
      targetId: group.id,
      targetType: 'compartment',
      message: `Compartment ${group.id} was opened on the server for the opening password of ${username}`,
      metadata: { user_id: person.id }
    });
  });
}

async function main() {
  const [command, groupId, username, ...rest] = process.argv.slice(2);
  if (command === 'list' && !groupId) {
    const groups = await list();
    if (groups.length === 0) console.log('There are no hidden groups.');
    for (const group of groups) {
      // Names are what somebody typed: quoted, so that none of them can steer the terminal.
      const people = group.people.map((name) => JSON.stringify(name)).join(', ') || 'nobody';
      console.log(
        `${group.id}  ${JSON.stringify(group.name)}  organisation ${group.organization_id} ` +
          `${JSON.stringify(group.organization)}  devices: ${group.devices}  opened by ${group.people.length}: ${people}`
      );
    }
    return;
  }
  if (command === 'give' && groupId && username && rest.length === 0) {
    await give(groupId, username);
    console.log(`Done. ${username} sees the group after opening the hidden groups with their password.`);
    return;
  }
  throw new Error(USAGE);
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}

module.exports = { list, give };
