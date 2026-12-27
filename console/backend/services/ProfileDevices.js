/** What every device with a WireGuard profile has in common, whether somebody adds it for themselves or as a pass. */
const crypto = require('crypto');
const { getPgPool } = require('../db/index');
const { allocateNextVip, normalisePublicKeyHex, publicKeyForms } = require('../utils/crypto');
const { firstFreeName } = require('../utils/deviceName');
const { effectiveSearchDomain } = require('../utils/meshNames');
const DeviceNameService = require('./DeviceNameService');

function isKey(value) {
  if (typeof value !== 'string') return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

// A node enrolled over the control plane stores its key in hex; a WireGuard
// configuration takes base64. The profile is built from this answer, so it carries the
// form every WireGuard app reads.
function wireguardKey(stored) {
  const hex = normalisePublicKeyHex(stored);
  return hex ? Buffer.from(hex, 'hex').toString('base64') : null;
}

async function keyInUse(publicKey, client = getPgPool()) {
  const { rowCount } = await client.query('SELECT 1 FROM nodes WHERE public_key = ANY($1::text[])', [
    publicKeyForms(publicKey)
  ]);
  return rowCount > 0;
}

/**
 * Adds the device in the caller's transaction, with an address and the first free name. `more` are the other columns.
 * Whoever makes it is not its person (migration 065) unless `more` says so.
 */
async function insert(client, { organizationId, makerId, name: wanted, publicKey, gatewayId, more }) {
  const id = `dev-${crypto.randomBytes(6).toString('hex')}`;
  const { rows } = await client.query('SELECT search_domain, slug FROM organizations WHERE id = $1', [organizationId]);
  const searchDomain = effectiveSearchDomain(rows[0]?.search_domain, rows[0]?.slug);
  const name = await firstFreeName(client, { organizationId, name: wanted, exceptId: id });
  const { overlayIpv4, overlayIpv6 } = await allocateNextVip(client);
  // The name other devices reach this one by (ADR 0034), unique in the organisation.
  const dnsName = await DeviceNameService.insertWithDnsName(client, { organizationId, name, searchDomain }, (label) => {
    const row = {
      id,
      user_id: makerId,
      name,
      public_key: publicKey,
      overlay_ipv4: overlayIpv4,
      overlay_ipv6: overlayIpv6,
      role: 'CLIENT_ORIGIN',
      ip_class: 'UNKNOWN',
      is_healthy: true,
      is_quarantined: false,
      organization_id: organizationId,
      device_kind: 'profile',
      gateway_node_id: gatewayId,
      dns_name: label,
      ...more
    };
    const columns = Object.keys(row);
    return client.query(
      `INSERT INTO nodes (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row)
    );
  });
  return { id, name, overlayIpv4, overlayIpv6, searchDomain, dnsName };
}

/**
 * What to answer when the database found something taken, or null for another error. Only the key is the person's to
 * change; any other unique clash (an overlay address taken in a race) is ours, so say so instead of blaming their key.
 */
function clashOf(err) {
  if (err?.code !== '23505') return null;
  return String(err.constraint || '').includes('public_key')
    ? { status: 409, body: { error: 'public_key is already in use', code: 'public_key_in_use' } }
    : {
        status: 503,
        body: { error: 'try_again', code: 'try_again', message: 'The device could not be added; try again.' }
      };
}

module.exports = { isKey, wireguardKey, keyInUse, insert, clashOf };
