/**
 * The name a person gives a device, and keeping two devices of one organisation apart by it.
 */
const { slugLabel, isReservedLabel } = require('./meshNames');

const DEVICE_NAME_MAX = 64;
/** A longer name is cut for the mesh, and a number at its end with it. */
const MESH_LABEL_MAX = 63;
const INVALID_NAME = {
  error: `name must be 1 to ${DEVICE_NAME_MAX} visible characters, with a letter or a digit`,
  code: 'invalid_name'
};

/**
 * What is said of every name and address that cannot be taken, whatever keeps it: it may be something that the caller may
 * not know of (ADR 0098). The code next to it says which field it is about, never why.
 */
const NOT_FREE = 'this cannot be used here: choose another';

/** The name as it is stored, or null when it cannot be one. `symbolsOnly` allows one with no letter or digit. */
function parseDeviceName(value, { symbolsOnly = false } = {}) {
  if (typeof value !== 'string') return null;
  // Characters nobody sees would let one name look like another. U+FE0F only colours an emoji.
  if (/[\p{Cc}\p{Cf}\u2800]|(?!\ufe0f)\p{Default_Ignorable_Code_Point}/u.test(value.trim())) return null;
  if (!(symbolsOnly ? /[^\s\ufe0f]/u : /[\p{L}\p{N}]/u).test(value)) return null;
  const name = value.trim().replace(/\s+/g, ' ');
  return name && name.length <= DEVICE_NAME_MAX ? name : null;
}

/** A device may be called "2024": it is no name people type for a service. */
const isReservedName = (label) => isReservedLabel(label) && !/^\d+$/.test(label);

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

/**
 * Every name of the organisation in the form the mesh gives it, those of services among them (ADR 0062): a device that
 * took the name of a service would be handed what people type for it.
 */
async function labelsInUse(client, organizationId, { exceptDevice = '', exceptService = '' } = {}) {
  const res = await client.query(
    `SELECT name, dns_name FROM nodes WHERE COALESCE(organization_id, 'org-default') = $1 AND id <> $2
      UNION ALL
     SELECT NULL, dns_label FROM services WHERE organization_id = $1 AND id <> $3 AND dns_label IS NOT NULL
      UNION ALL
     SELECT NULL, dns_label FROM resting_service_names WHERE organization_id = $1 AND until > NOW()`,
    [organizationId || 'org-default', exceptDevice, exceptService]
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
  return (
    isReservedName(keyOf(name)) ||
    (await labelsInUse(client, organizationId, { exceptDevice: exceptId })).has(keyOf(name))
  );
}

/** The first `length` units of a text, without half an emoji at the end. */
const cut = (text, length) => text.slice(0, length).replace(/[\ud800-\udbff]$/, '');

/** `name`, or "name 2", "name 3"... when another device of the organisation already has it. */
async function firstFreeName(client, { organizationId, name, exceptId }) {
  await lockNames(client, organizationId);
  const taken = await labelsInUse(client, organizationId, { exceptDevice: exceptId });
  for (let n = 1; n <= taken.size + 2; n++) {
    const suffix = n === 1 ? '' : ` ${n}`;
    const candidate = suffix ? `${cut(name, MESH_LABEL_MAX - suffix.length)}${suffix}` : name;
    if (!taken.has(keyOf(candidate)) && !isReservedName(keyOf(candidate))) return candidate;
  }
  return name;
}

module.exports = { INVALID_NAME, NOT_FREE, parseDeviceName, lockNames, labelsInUse, isNameTaken, firstFreeName };
