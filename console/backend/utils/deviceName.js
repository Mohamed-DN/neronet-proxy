/**
 * The name a person gives a device, and keeping two devices of one organisation apart by it.
 */
const { slugLabel } = require('./meshNames');

const DEVICE_NAME_MAX = 64;
/** A longer name is cut for the mesh, and a number at its end with it. */
const MESH_LABEL_MAX = 63;
const INVALID_NAME = {
  error: `name must be 1 to ${DEVICE_NAME_MAX} visible characters, with a letter or a digit`,
  code: 'invalid_name'
};

/** The name as it is stored, or null when it cannot be one. `symbolsOnly` allows one with no letter or digit. */
function parseDeviceName(value, { symbolsOnly = false } = {}) {
  if (typeof value !== 'string') return null;
  // Characters nobody sees would let one name look like another. U+FE0F only colours an emoji.
  if (/[\p{Cc}\p{Cf}\u2800]|(?!\ufe0f)\p{Default_Ignorable_Code_Point}/u.test(value.trim())) return null;
  if (!(symbolsOnly ? /[^\s\ufe0f]/u : /[\p{L}\p{N}]/u).test(value)) return null;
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

/** The first `length` units of a text, without half an emoji at the end. */
const cut = (text, length) => text.slice(0, length).replace(/[\ud800-\udbff]$/, '');

/** `name`, or "name 2", "name 3"... when another device of the organisation already has it. */
async function firstFreeName(client, { organizationId, name, exceptId }) {
  await lockNames(client, organizationId);
  const taken = await otherNames(client, organizationId, exceptId);
  for (let n = 1; n <= taken.size + 1; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const candidate = suffix ? `${cut(name, MESH_LABEL_MAX - suffix.length)}${suffix}` : name;
    if (!taken.has(keyOf(candidate))) return candidate;
  }
  return name;
}

module.exports = { INVALID_NAME, parseDeviceName, lockNames, isNameTaken, firstFreeName };
