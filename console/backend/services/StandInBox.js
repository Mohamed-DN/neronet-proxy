/**
 * What the stand-in is given (ADR 0097), in two parts that open apart. Everything in it is NAMED here, field by field: what a
 * later version adds to a map or a table stays out until somebody writes it down in this file.
 */
const { getPgPool } = require('../db/index');
const AlertService = require('./AlertService');
const DeviceAdmission = require('./DeviceAdmission');
const Envelope = require('./StandInEnvelope');
const NetmapService = require('./NetmapService');
const TransportPolicyService = require('./TransportPolicyService');
const { normalisePublicKeyHex } = require('../utils/crypto');

const CAPABILITY = 'stand-in-v1';

const portsOf = ({ start, end }) => ({ start, end });

/**
 * When something of a device ends here although its map does not say so: this server would close it then, and in the dark
 * nobody does. By the id of the device and by its address. A key that is renewed by use has no such end.
 */
async function endsOf() {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.overlay_ipv4 AS vip,
            LEAST(n.pass_ends_at,
                  CASE WHEN $1 AND NOT n.key_auto_renew AND n.profile_gateway_endpoint IS NULL THEN n.key_expires_at END,
                  (SELECT MAX(s.absolute_expires_at) FROM app_sessions s WHERE s.node_id = n.id AND s.revoked_at IS NULL)) AS ends
       FROM nodes n`,
    [!DeviceAdmission.expiryDisabled()]
  );
  return new Map(rows.filter((r) => r.ends).flatMap((r) => [r.id, r.vip].map((name) => [name, r.ends])));
}

/** The end of a rule: its own, or that of the device it lets in where that comes first. A refusal never ends. */
const untilOf = (rule, ends) =>
  rule.action === 'ACCEPT' ? earlier(rule.until, ends.get(rule.allowed_peer_vip)) : rule.until;

function earlier(said, end) {
  if (!end || (said && new Date(said) <= end)) return said;
  return end.toISOString().replace(/\.\d+Z$/, 'Z');
}

const ruleOf = (ends) => (rule) => ({
  allowed_peer_vip: rule.allowed_peer_vip,
  protocol: rule.protocol,
  port_ranges: rule.port_ranges.map(portsOf),
  action: rule.action,
  is_directional: rule.is_directional,
  ...(untilOf(rule, ends) && { until: untilOf(rule, ends) })
});

const policyOf = (policy, ends) => ({
  node_id: policy.node_id,
  overlay_ipv4: policy.overlay_ipv4,
  inbound_rules: policy.inbound_rules.map(ruleOf(ends)),
  outbound_rules: policy.outbound_rules.map(ruleOf(ends)),
  epoch: policy.epoch
});

/**
 * What one device may do at most, from the map it gets itself. `addresses` are those of the devices there are: the networks of
 * a home, an exit and whatever else a peer routes are not in it.
 */
const stateOf = (nodeId, map, addresses, ends, { madeAt, backupDays }) => ({
  node_id: nodeId,
  number: map.version,
  made_at: madeAt,
  backup_days: backupDays,
  peers: map.peers.map((peer) => ({
    public_key: peer.public_key_hex,
    overlay: peer.allowed_ips.filter((ip) => addresses.has(ip)),
    // An exit and a gateway for a home let a device in as a peer, without a rule that could end.
    ...(earlier(peer.ends_at, ends.get(peer.node_id)) && { ends_at: earlier(peer.ends_at, ends.get(peer.node_id)) }),
    // Of a device that this one, a gateway, applies it for.
    ...(peer.acl && { acl: policyOf(peer.acl, ends) })
  })),
  acl: policyOf(map.acl, ends)
});

async function addressesOf() {
  const { rows } = await getPgPool().query('SELECT overlay_ipv4, overlay_ipv6 FROM nodes');
  return new Set(
    rows.flatMap((r) => [r.overlay_ipv4 && `${r.overlay_ipv4}/32`, r.overlay_ipv6 && `${r.overlay_ipv6}/128`])
  );
}

/**
 * The keys of the devices that a map names and that are no peers: behind a gateway, or guests of a screen. With those of the
 * peers they are all that this device is told of what the stand-in closes.
 */
function othersOf(nodeId, map, keys) {
  const ids = [
    ...(map.identities ?? []).map((one) => one.node_id),
    ...(map.exit_clients ?? []).map((one) => one.node_id),
    ...(map.self.lan_networks ?? []).flatMap((lan) => lan.clients.map((one) => one.node_id)),
    ...(map.self.shared_screen?.devices ?? []).map((one) => one.id)
  ];
  const peers = new Set(map.peers.map((peer) => peer.node_id));
  const others = ids.filter((id) => id !== nodeId && !peers.has(id) && keys.has(id));
  return [...new Set(others.map((id) => keys.get(id)))].sort();
}

/** For the devices that know a stand-in and are let in, each with what only the stand-in accepts of it. */
async function networkPart({ home, credentials, madeAt, backupDays }) {
  const { rows } = await getPgPool().query(
    `SELECT n.id, n.public_key FROM nodes n JOIN organizations o ON o.id = COALESCE(n.organization_id, 'org-default')
      WHERE $1 = ANY(n.node_capabilities) AND NOT n.is_quarantined AND n.admission_hold IS NULL AND n.device_kind <> 'profile'
        AND o.destroyed_at IS NULL ORDER BY n.id`,
    [CAPABILITY]
  );
  const addresses = await addressesOf();
  const ends = await endsOf();
  const { rows: all } = await getPgPool().query('SELECT id, public_key FROM nodes');
  const keys = new Map(all.map((n) => [n.id, normalisePublicKeyHex(n.public_key)?.toLowerCase()]).filter(([, k]) => k));
  const nodes = [];
  for (const { id, public_key: stored } of rows) {
    const key = normalisePublicKeyHex(stored);
    const map = key && (await NetmapService.buildNetmap(id));
    if (!map?.acl) continue;
    const state = stateOf(id, map, addresses, ends, { madeAt, backupDays });
    const others = othersOf(id, map, keys);
    nodes.push({
      node_id: id,
      public_key: key.toLowerCase(),
      credential_sha256: Envelope.sha256(Envelope.credentialOf(credentials, id)),
      state: Envelope.sign('node-state', state, home),
      ...(others.length > 0 && { others })
    });
  }
  return { nodes };
}

/**
 * For the page of the stand-in: who can be blocked there, and the codes of who may. A device in a hidden sub-network is not
 * among the devices: that page could not ask for the password that opens those. Its key goes with its person, without a name, so
 * that it is closed together with them, and the page never shows nor counts it.
 */
async function peoplePart() {
  const pool = getPgPool();
  const { rows: codes } = await pool.query(
    `SELECT c.user_id AS person, ARRAY_AGG(c.sha256::text ORDER BY c.sha256) AS sha256
       FROM stand_in_codes c JOIN users u ON u.id = c.user_id
      WHERE u.role = 'super-admin' AND u.status = 'active' GROUP BY c.user_id ORDER BY c.user_id`
  );
  const { rows: people } = await pool.query(
    "SELECT id, username AS name FROM users WHERE status = 'active' ORDER BY id"
  );
  const known = new Set(people.map((p) => p.id));
  const { rows } = await pool.query(
    `SELECT n.id, n.name, n.public_key, COALESCE(n.person_user_id, n.user_id) AS person, ${AlertService.visible} AS shown
       FROM nodes n WHERE NOT n.is_quarantined AND n.admission_hold IS NULL ORDER BY n.id`
  );
  const unnamed = (id) =>
    rows
      .filter((n) => !n.shown && n.person === id)
      .map((n) => normalisePublicKeyHex(n.public_key)?.toLowerCase())
      .filter(Boolean);
  const devices = rows
    .filter((n) => n.shown)
    .map((n) => ({
      public_key: normalisePublicKeyHex(n.public_key)?.toLowerCase(),
      name: n.name || n.id,
      person: known.has(n.person) ? n.person : null
    }))
    .filter((d) => d.public_key);
  return {
    codes: codes.map(({ person, sha256 }) => ({ person, sha256 })),
    people: people.map(({ id, name }) => ({ id, name, ...(unnamed(id).length > 0 && { keys: unnamed(id) }) })),
    devices
  };
}

/** All of it, open, and what it was made from without the times: two of the same need not be sent twice at once. */
async function contentOf({ home, credentials, backupDays }) {
  const madeAt = Math.floor(Date.now() / 1000);
  const network = await networkPart({ home, credentials, madeAt, backupDays });
  const people = await peoplePart();
  const relayKeys = (await TransportPolicyService.admissionSnapshot()).keys;
  const withoutTime = network.nodes.map(({ state, ...node }) => {
    const { made_at: _, number: __, peers, acl } = JSON.parse(Buffer.from(state.payload, 'base64').toString());
    const calm = (policy) => policy && { ...policy, epoch: 0 };
    return { ...node, peers: peers.map((peer) => ({ ...peer, acl: calm(peer.acl) })), acl: calm(acl) };
  });
  return {
    madeAt,
    network,
    people,
    relayKeys,
    digest: Envelope.sha256(JSON.stringify([withoutTime, people, relayKeys, backupDays]))
  };
}

/** The payload of the envelope `box`. */
const payloadOf = (content, { number, shares, backupDays, survivalNumber }) => ({
  number,
  made_at: content.madeAt,
  network: Envelope.sealPart('network', number, content.network, shares),
  people: Envelope.sealPart('people', number, content.people, shares),
  relay_keys: content.relayKeys,
  backup_days: backupDays,
  survival_number: survivalNumber,
  share_network: shares.stand_in.network,
  share_people: shares.stand_in.people
});

module.exports = { CAPABILITY, stateOf, contentOf, payloadOf };
