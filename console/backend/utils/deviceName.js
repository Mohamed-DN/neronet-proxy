/**
 * The name a person gives a device, and keeping two devices of one organisation apart by it.
 */
const { slugLabel } = require('./meshNames');

const DEVICE_NAME_MAX = 64;

/** The name as it is stored, or null when it cannot be one. */
function parseDeviceName(value) {
  if (typeof value !== 'string') return null;
  // Control and formatting characters would let one name look like another.
  if (/[\p{Cc}\p{Cf}]/u.test(value.trim())) return null;
  const name = value.trim().replace(/\s+/g, ' ');
  return name && name.length <= DEVICE_NAME_MAX ? name : null;
}

/** What makes two names the same: the mesh name both would get, else the text itself. */
const keyOf = (name) => slugLabel(name) || String(name).toLowerCase();

/**
 * Hold the names of one organisation until the caller's transaction ends, so that two changes
 * at once cannot both find a name free. Take it before locking a node's row.
 */
async function lockNames(client, organizationId) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('device-names'), hashtext($1))", [
    organizationId || 'org-default'
  ]);
}

async function otherNames(client, organizationId, exceptId) {
  const res = await client.query(
    `SELECT name, dns_name FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1 AND id <> $2`,
    [organizationId || 'org-default', exceptId]
  );
  // A device of the WireGuard app keeps the mesh name it was created with when it is renamed.
  return new Set(
    res.rows.flatMap((r) => [
      ...(r.name ? [keyOf(r.name)] : []),
      ...(r.dns_name ? [String(r.dns_name).split('.')[0].toLowerCase()] : [])
    ])
  );
}

async function isNameTaken(client, { organizationId, name, exceptId }) {
  return (await otherNames(client, organizationId, exceptId)).has(keyOf(name));
}

/** `name`, or "name 2", "name 3"... when another device of the organisation already has it. */
async function firstFreeName(client, { organizationId, name, exceptId }) {
  await lockNames(client, organizationId);
  const taken = await otherNames(client, organizationId, exceptId);
  for (let n = 1; n <= taken.size + 1; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const candidate = `${name.slice(0, DEVICE_NAME_MAX - suffix.length)}${suffix}`;
    if (!taken.has(keyOf(candidate))) return candidate;
  }
  return name;
}

module.exports = { DEVICE_NAME_MAX, parseDeviceName, lockNames, isNameTaken, firstFreeName };
