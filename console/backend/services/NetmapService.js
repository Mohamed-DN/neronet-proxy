/**
 * The netmap: one complete document per node, versioned.
 *
 * Until now a node could learn its compiled ACL policy and its subnet routes, and
 * nothing else. It was never told that another node existed, where that node was, or
 * which key it speaks WireGuard with, so `pkg/dataplane` had to be handed a peer file
 * written by hand. This service is what replaces that file.
 *
 * Three properties the rest of the design rests on:
 *
 *  - **Complete, not incremental.** A peer the control plane stops sending is a peer
 *    the node must stop talking to, and an incremental feed cannot express that.
 *    `Device.SetPeers` takes the whole set and replaces it in one operation.
 *  - **Compiled, not enumerated.** A peer appears only if the compiled policy permits
 *    traffic between the two nodes in at least one direction. A node never learns of
 *    nodes it cannot reach, so the peer set is not an inventory of the fleet.
 *  - **Deterministic.** Peers are sorted by node id, allowed IPs by address family
 *    then address, endpoints lexicographically, and every object is built with a fixed
 *    key order. Two builds from the same database state serialise to the same bytes,
 *    which is what makes an unchanged version mean unchanged.
 *
 * The version is the `netmap` row of `mesh_epochs`: one global counter, not one per
 * node. A global counter over-signals (a node re-fetches a document that turns out to
 * be identical) and can never under-signal, and under-signalling is the failure that
 * leaves a revoked peer reachable.
 */

const net = require('net');
const { getDatabase, isPostgres, getPgPool } = require('../db/index');
const { normalisePublicKeyHex } = require('../utils/crypto');
const ServiceNames = require('./ServiceNames');
const { effectiveSearchDomain, slugLabel } = require('../utils/meshNames');
const TransportPolicyService = require('./TransportPolicyService');
const AclEngine = require('./AclEngine');
const RouteEngine = require('./RouteEngine');
const RevocationEngine = require('./RevocationEngine');
const SignedDeviceList = require('./SignedDeviceList');
const ExitService = require('./ExitService');
const WholeNetwork = require('./WholeNetwork');
const DevicePersonService = require('./DevicePersonService');
const ProfileGatewayService = require('./ProfileGatewayService');
const AccessMethodService = require('./AccessMethodService');
const ConnectionOrderService = require('./ConnectionOrderService');
const Passes = require('./Passes');
const { CAPABILITY: RULE_END, endOf } = require('../utils/ends');

// --- Configured constants ----------------------------------------------------
//
// These are configuration, not measurements: they describe how the operator wants the
// overlay to run, and every node in a deployment gets the same values.

/**
 * Overlay MTU. 1280, so a full packet is 1340 bytes on the wire over IPv4 and 1360 over
 * IPv6, and crosses mobile, PPPoE and tunnelled lines whole. At 1380 a line that carries
 * 1420 bytes had to cut every full packet: scripts/dev/net-bench.py measured 47 to 397
 * Mbit/s there against 1043 to 1822, and nothing at all where fragments are dropped. On a
 * 1500 byte line the two measured the same.
 * Onion cells stay 1420 bytes as logical units on a TCP stream, which TCP segments;
 * they are not packets and this number does not constrain them.
 */
const DEFAULT_OVERLAY_MTU = 1280;
/** A relay ends a connection that sends more than 2 KiB at once: a full packet and WireGuard's and DERP's own bytes. */
const MAX_OVERLAY_MTU = 1900;
const OVERLAY_MTU = overlayMtu(process.env.SOVEREIGN_OVERLAY_MTU);

/** The UDP port every node binds for WireGuard. */
const LISTEN_PORT = positiveInt(process.env.SOVEREIGN_WG_LISTEN_PORT, 51820);

/**
 * WireGuard persistent keepalive. Non-zero so a node that ends up behind a NAT keeps
 * its mapping open; on the compose fleet, where every node is on one bridge, it costs
 * one small datagram per peer per interval.
 */
const KEEPALIVE_SECONDS = nonNegativeInt(process.env.SOVEREIGN_NETMAP_KEEPALIVE_SECONDS, 25);

/**
 * How long a node may keep running on a netmap it can no longer refresh. Past this it
 * removes every peer: fail-static up to the bound, fail-closed after it. The default
 * matches ADR 0020.
 */
const MAX_STALENESS_SECONDS = positiveInt(process.env.SOVEREIGN_MAX_NETMAP_STALENESS_SECONDS, 86400);

/**
 * Endpoint changes bump the version at most once per node per window.
 *
 * A node heartbeats every 15 s. An endpoint that flaps between two values would
 * otherwise move the version on every beat and make the whole fleet re-fetch. The
 * endpoints themselves are always stored; only the bump is rate limited.
 */
const ENDPOINT_DEBOUNCE_SECONDS = positiveInt(process.env.SOVEREIGN_ENDPOINT_DEBOUNCE_SECONDS, 5);

/** At most this many endpoints are kept for a node. */
const MAX_ENDPOINTS = 8;

/** An endpoint renders as "ip:port"; anything longer than this is not one. */
const MAX_ENDPOINT_LENGTH = 64;

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function overlayMtu(raw) {
  const mtu = positiveInt(raw, DEFAULT_OVERLAY_MTU);
  if (mtu <= MAX_OVERLAY_MTU) return mtu;
  console.warn(`[Netmap] SOVEREIGN_OVERLAY_MTU=${mtu} is more than a relay carries; using ${MAX_OVERLAY_MTU}`);
  return MAX_OVERLAY_MTU;
}

function nonNegativeInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

async function query(pgSql, pgParams, sqliteSql, sqliteParams, client = null) {
  if (isPostgres()) {
    return (await (client || getPgPool()).query(pgSql, pgParams)).rows;
  }

  const db = getDatabase();
  const statement = db.prepare(sqliteSql);
  if (/^\s*select/i.test(sqliteSql)) return statement.all(...sqliteParams);
  statement.run(...sqliteParams);
  return [];
}

// --- Version -----------------------------------------------------------------

/** The version a node compares against what it holds. */
async function getVersion() {
  return AclEngine.getEpoch('netmap');
}

/** Advance the version so every node re-fetches. */
async function bumpVersion(client = null) {
  return AclEngine.bumpNetmap(client);
}

// --- Endpoint intake ---------------------------------------------------------

function parseIPv4(text) {
  const parts = String(text).split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

const OVERLAY_V6 = new net.BlockList();
OVERLAY_V6.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
const V4_INSIDE_V6 = new net.BlockList();
V4_INSIDE_V6.addSubnet('::ffff:0:0', 96, 'ipv6');

/**
 * Reject an address a peer could never dial.
 *
 * Loopback and link-local are the two that matter in practice: a node that reports
 * 127.0.0.1 or fe80::… as a candidate is reporting an address that means something
 * different on every machine that reads it, and a peer that tries it either talks to
 * itself or to whatever is on its own link. The unspecified address is rejected for
 * the same reason.
 */
function classifyAddress(text) {
  const raw = String(text || '').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  const octets = parseIPv4(raw);
  if (octets) {
    if (octets[0] === 127) return { ok: false, reason: 'loopback' };
    if (octets[0] === 169 && octets[1] === 254) return { ok: false, reason: 'link-local' };
    if (octets.every((o) => o === 0)) return { ok: false, reason: 'unspecified' };
    // An address of the mesh is inside the tunnel: whoever dialled it would dial the tunnel through itself, or somebody else.
    if (octets[0] === 100 && octets[1] >= 64 && octets[1] < 128) return { ok: false, reason: 'overlay' };
    return { ok: true, family: 4, address: octets.join('.') };
  }

  // IPv6: accepted in hexadecimal only, and stored in lower case. An address that cannot
  // be recognised is rejected rather than stored, because an endpoint the control plane cannot reason about is one it would
  // hand to every peer in the fleet.
  const lower = raw.toLowerCase();
  if (!/^[0-9a-f:]+$/.test(lower) || !net.isIPv6(lower)) {
    return { ok: false, reason: 'malformed' };
  }
  if (lower === '::1') return { ok: false, reason: 'loopback' };
  if (lower === '::') return { ok: false, reason: 'unspecified' };
  // fe80::/10 is fe80: through febf:.
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return { ok: false, reason: 'link-local' };

  if (OVERLAY_V6.check(lower, 'ipv6')) return { ok: false, reason: 'overlay' };
  // An IPv4 address written as IPv6 would pass by the look at the first (::ffff:7f00:1). No node reports one.
  if (V4_INSIDE_V6.check(lower, 'ipv6')) return { ok: false, reason: 'malformed' };

  return { ok: true, family: 6, address: lower };
}

/** "ip:port", with IPv6 bracketed, which is the form wireguard-go takes. */
function renderEndpoint(family, address, port) {
  return family === 6 ? `[${address}]:${port}` : `${address}:${port}`;
}

/**
 * Validate what a node reported about itself.
 *
 * Returns the endpoints that were kept, in a deterministic order, and one rejection
 * record per entry that was dropped. Nothing throws: a node with one bad candidate
 * still gets its good ones stored, and the rejections are visible to the caller so
 * they can be logged rather than guessed at.
 */
function validateEndpoints(raw) {
  const accepted = [];
  const rejected = [];

  if (!Array.isArray(raw)) {
    return { endpoints: accepted, rejected, truncated: false };
  }

  const seen = new Set();

  for (const entry of raw) {
    // A node may report either the structured form the registration uses or a bare
    // "ip:port" string. Both normalise to the structured form, which is what the
    // nodes.endpoints column and /v4/control/discover already carry.
    let addressText;
    let portValue;
    let protocol = 'udp';
    let isStun = false;

    if (typeof entry === 'string') {
      const text = entry.trim();
      const cut = text.lastIndexOf(':');
      if (cut <= 0) {
        rejected.push({ entry: text.slice(0, MAX_ENDPOINT_LENGTH), reason: 'malformed' });
        continue;
      }
      addressText = text.slice(0, cut).replace(/^\[|\]$/g, '');
      portValue = text.slice(cut + 1);
    } else if (entry && typeof entry === 'object') {
      addressText = entry.ip_address;
      portValue = entry.port;
      if (entry.protocol) protocol = String(entry.protocol).toLowerCase();
      isStun = Boolean(entry.is_stun_discovered);
    } else {
      rejected.push({ entry: String(entry).slice(0, MAX_ENDPOINT_LENGTH), reason: 'malformed' });
      continue;
    }

    const classified = classifyAddress(addressText);
    if (!classified.ok) {
      rejected.push({ entry: String(addressText).slice(0, MAX_ENDPOINT_LENGTH), reason: classified.reason });
      continue;
    }

    const port = Number(portValue);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      rejected.push({ entry: `${classified.address}:${portValue}`.slice(0, MAX_ENDPOINT_LENGTH), reason: 'port' });
      continue;
    }

    if (!['udp', 'tcp', 'ws', 'http3'].includes(protocol)) {
      rejected.push({ entry: renderEndpoint(classified.family, classified.address, port), reason: 'protocol' });
      continue;
    }

    const rendered = renderEndpoint(classified.family, classified.address, port);
    if (rendered.length > MAX_ENDPOINT_LENGTH) {
      rejected.push({ entry: rendered.slice(0, MAX_ENDPOINT_LENGTH), reason: 'too long' });
      continue;
    }

    const key = `${protocol}|${rendered}`;
    if (seen.has(key)) continue;
    seen.add(key);

    accepted.push({
      ip_address: classified.address,
      port,
      protocol,
      is_stun_discovered: isStun,
      // Not stored; carried so the caller can order and render without re-parsing.
      _family: classified.family,
      _rendered: rendered
    });
  }

  // Deterministic: STUN-discovered candidates first (they are the ones a peer on
  // another network can actually use), then lexicographic.
  accepted.sort((a, b) => {
    if (a.is_stun_discovered !== b.is_stun_discovered) return a.is_stun_discovered ? -1 : 1;
    return a._rendered.localeCompare(b._rendered);
  });

  const truncated = accepted.length > MAX_ENDPOINTS;
  const kept = accepted.slice(0, MAX_ENDPOINTS);

  return { endpoints: kept, rejected, truncated };
}

/**
 * A comparison key that does not depend on how the database gave the value back.
 *
 * PostgreSQL stores this column as jsonb, which normalises key order, so comparing
 * JSON.stringify of the stored value against JSON.stringify of the new one reported a
 * change on every single heartbeat -- the content was identical and the key order was
 * not. On the six-node fleet that moved the netmap version twice every fifteen
 * seconds and made every node re-fetch a document it already had.
 */
function endpointKey(list) {
  return list.map((e) => `${e.ip_address}|${e.port}|${e.protocol}|${e.is_stun_discovered ? 1 : 0}`).join(',');
}

function storedShape(endpoints) {
  return endpoints.map((e) => ({
    ip_address: e.ip_address,
    port: e.port,
    protocol: e.protocol,
    is_stun_discovered: e.is_stun_discovered
  }));
}

function parseJsonColumn(value, fallback) {
  if (Array.isArray(value) || (value && typeof value === 'object')) return value;
  if (typeof value !== 'string') return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch (err) {
    return fallback;
  }
}

/**
 * Store the endpoints a node reported and, when they changed, advance the version.
 *
 * The write happens whatever the debounce decides. What the debounce holds back is only
 * the bump, which is what costs the fleet a re-fetch, and it holds it back until the
 * interval is over: later reports of the same endpoints change nothing, so a bump left out
 * would leave the peers with the old address until something else moved the version.
 */
let heldBump = null;

function bumpLater(delayMs) {
  if (heldBump) return;
  heldBump = setTimeout(() => {
    heldBump = null;
    bumpVersion().catch((err) => {
      console.error("[NETMAP] Could not announce a node's new endpoints, trying again:", err.message);
      // The endpoints are stored: no later report of them would announce them.
      bumpLater(ENDPOINT_DEBOUNCE_SECONDS * 1000);
    });
  }, delayMs);
  heldBump.unref();
}

async function recordEndpoints(nodeId, reported, now = new Date(), client = null) {
  const { endpoints, rejected, truncated } = validateEndpoints(reported);

  const rows = await query(
    'SELECT endpoints, endpoints_bumped_at FROM nodes WHERE id = $1',
    [nodeId],
    'SELECT endpoints, endpoints_bumped_at FROM nodes WHERE id = ?',
    [nodeId],
    client
  );

  if (rows.length === 0) {
    return { stored: false, changed: false, bumped: false, rejected, truncated };
  }

  const stored = storedShape(endpoints);
  const previous = storedShape(validateEndpoints(parseJsonColumn(rows[0].endpoints, [])).endpoints);
  const changed = endpointKey(previous) !== endpointKey(stored);

  if (!changed) {
    return { stored: true, changed: false, bumped: false, rejected, truncated };
  }

  const lastBump = rows[0].endpoints_bumped_at ? new Date(rows[0].endpoints_bumped_at) : null;
  const sinceBumpMs = lastBump && !Number.isNaN(lastBump.getTime()) ? now.getTime() - lastBump.getTime() : Infinity;
  // A last time in the future is from before the clock was set back.
  const bump = sinceBumpMs < 0 || sinceBumpMs >= ENDPOINT_DEBOUNCE_SECONDS * 1000;

  const json = JSON.stringify(stored);

  if (bump) {
    await query(
      'UPDATE nodes SET endpoints = $1::jsonb, endpoints_bumped_at = $2, updated_at = NOW() WHERE id = $3',
      [json, now.toISOString(), nodeId],
      "UPDATE nodes SET endpoints = ?, endpoints_bumped_at = ?, updated_at = datetime('now') WHERE id = ?",
      [json, now.toISOString(), nodeId],
      client
    );
    await bumpVersion(client);
  } else {
    await query(
      'UPDATE nodes SET endpoints = $1::jsonb, updated_at = NOW() WHERE id = $2',
      [json, nodeId],
      "UPDATE nodes SET endpoints = ?, updated_at = datetime('now') WHERE id = ?",
      [json, nodeId],
      client
    );
    bumpLater(ENDPOINT_DEBOUNCE_SECONDS * 1000 - sinceBumpMs);
  }

  return { stored: true, changed: true, bumped: bump, rejected, truncated };
}

// --- Building the document ---------------------------------------------------

const CONCRETE_PROTOCOLS = ['TCP', 'UDP', 'ICMP'];

function expandProtocol(protocol) {
  const name = String(protocol || 'ALL').toUpperCase();
  return name === 'ALL' ? CONCRETE_PROTOCOLS : [name];
}

/** Ports in `ranges` that no interval in `denied` already covers. */
function hasUncoveredPort(ranges, denied) {
  for (const range of ranges) {
    let remaining = [[Number(range.start) || 0, Number.isFinite(Number(range.end)) ? Number(range.end) : 65535]];

    for (const [dStart, dEnd] of denied) {
      const next = [];
      for (const [start, end] of remaining) {
        if (dEnd < start || dStart > end) {
          next.push([start, end]);
          continue;
        }
        if (dStart > start) next.push([start, dStart - 1]);
        if (dEnd < end) next.push([dEnd + 1, end]);
      }
      remaining = next;
      if (remaining.length === 0) break;
    }

    if (remaining.length > 0) return true;
  }
  return false;
}

/**
 * Peers the compiled policy permits traffic with, in at least one direction.
 *
 * This has to reproduce how `pkg/acl` reads the same list, which is first match wins
 * in order. A peer named only by DROP entries is forbidden and must not appear in the
 * netmap at all -- the node would otherwise hold its key and its endpoint for traffic
 * it may not send. A peer denied on one port and allowed on the rest is permitted, so
 * the check is not "does an ACCEPT exist" but "does an ACCEPT survive the DROPs that
 * precede it".
 *
 * Getting this wrong in the permissive direction is the failure that matters: it hands
 * a node the key of a peer the operator forbade.
 */
function permittedPeerVIPs(policy) {
  const permitted = new Set();
  if (!policy) return permitted;

  for (const direction of [policy.inbound_rules || [], policy.outbound_rules || []]) {
    // Per peer, per concrete protocol, the port intervals an earlier DROP has taken.
    const denied = new Map();

    for (const rule of direction) {
      const vip = rule.allowed_peer_vip ? String(rule.allowed_peer_vip) : null;
      if (!vip) continue;

      const ranges =
        Array.isArray(rule.port_ranges) && rule.port_ranges.length > 0 ? rule.port_ranges : [{ start: 0, end: 65535 }];
      const protocols = expandProtocol(rule.protocol);
      const accept = String(rule.action || '').toUpperCase() === 'ACCEPT';

      for (const protocol of protocols) {
        const key = `${vip}|${protocol}`;
        const taken = denied.get(key) || [];

        if (accept) {
          if (hasUncoveredPort(ranges, taken)) permitted.add(vip);
          continue;
        }

        for (const range of ranges) {
          taken.push([Number(range.start) || 0, Number.isFinite(Number(range.end)) ? Number(range.end) : 65535]);
        }
        denied.set(key, taken);
      }
    }
  }

  return permitted;
}

/** Turn Go's {IP, Mask} encoding of a *net.IPNet back into a CIDR string. */
function goIPNetToCidr(network) {
  if (!network || typeof network.IP !== 'string' || typeof network.Mask !== 'string') return null;

  const mask = Buffer.from(network.Mask, 'base64');
  let bits = 0;
  for (const byte of mask) {
    for (let i = 7; i >= 0; i--) {
      if ((byte >> i) & 1) bits++;
      else return `${network.IP}/${bits}`;
    }
  }
  return `${network.IP}/${bits}`;
}

/**
 * Sort allowed IPs by family then by address, so the same set always serialises the
 * same way. Sorting the strings alone would put "100.64.0.10/32" before
 * "100.64.0.2/32", which is stable but reads as an error in a report.
 */
function sortAllowedIPs(list) {
  return list.slice().sort((a, b) => {
    const [aAddr] = a.split('/');
    const [bAddr] = b.split('/');
    const aV4 = parseIPv4(aAddr);
    const bV4 = parseIPv4(bAddr);
    if (aV4 && !bV4) return -1;
    if (!aV4 && bV4) return 1;
    if (aV4 && bV4) {
      for (let i = 0; i < 4; i++) {
        if (aV4[i] !== bV4[i]) return aV4[i] - bV4[i];
      }
      return a.localeCompare(b);
    }
    return a.localeCompare(b);
  });
}

function computeDNSName(name, explicitDnsName, domain) {
  // Older rows hold a whole name: its ending is the organisation's, which may have another by now.
  const label = String(explicitDnsName || '').split('.')[0];
  if (label) return domain ? `${label}.${domain}` : label;
  if (!name) return undefined;
  const slug = slugLabel(name);
  if (!slug) return undefined;
  return domain ? `${slug}.${domain}` : slug;
}

/** The name the mesh answers for a device, or undefined. A device of the WireGuard app keeps only its stored label. */
function meshNameOf({ name, dns_name: stored, device_kind: kind, search_domain: domain, org_slug: slug }) {
  const suffix = effectiveSearchDomain(domain, slug);
  const label = kind === 'profile' && stored ? String(stored).split('.')[0] : '';
  return label ? `${label}.${suffix}` : computeDNSName(name, kind === 'profile' ? undefined : stored, suffix);
}

/**
 * Build the netmap for one node.
 *
 * Returns null when the node is unknown. The document carries no timestamp: the
 * caller adds `generated_at_unix`, so that two builds from the same database state
 * serialise to identical bytes and the determinism can be asserted on the bytes
 * rather than on a field-by-field comparison that could miss one.
 */
async function compileNetmap(nodeId) {
  const selfRows = await query(
    `SELECT n.id, n.name, n.dns_name, n.organization_id, n.overlay_ipv4, n.overlay_ipv6, n.is_quarantined, n.transport, n.daita_mode, n.transports_built, n.node_capabilities, n.router_port, n.lan_networks, n.awg_port, n.vless_port, n.device_kind, n.profile_gateway_endpoint, n.role, o.search_domain, CASE WHEN o.old_search_domain_until > NOW() THEN o.old_search_domain END AS old_search_domain, o.slug as org_slug
       FROM nodes n
       LEFT JOIN organizations o ON n.organization_id = o.id
      WHERE n.id = $1`,
    [nodeId],
    `SELECT n.id, n.name, n.dns_name, n.organization_id, n.overlay_ipv4, n.overlay_ipv6, n.is_quarantined, n.transport, n.daita_mode, n.transports_built, n.node_capabilities, NULL AS awg_port, NULL AS vless_port, 'mesh' AS device_kind, NULL AS profile_gateway_endpoint, n.role, o.search_domain, o.slug as org_slug
       FROM nodes n
       LEFT JOIN organizations o ON n.organization_id = o.id
      WHERE n.id = ?`,
    [nodeId]
  );

  if (selfRows.length === 0) return null;
  const self = selfRows[0];
  const searchDomain = effectiveSearchDomain(self.search_domain, self.org_slug);
  const knows = (capability) => parseJsonColumn(self.node_capabilities, []).includes(capability);
  const ends = { ends: knows(RULE_END) };

  // First, and alone: a change that comes in between must give a new document an old number, which is fetched again, and
  // never an old document the new number.
  const version = await getVersion();
  const [policy, revokedKeys, revokedForSelf] = await Promise.all([
    AclEngine.compilePolicyFor(nodeId, ends),
    RevocationEngine.activeRevocations(),
    RevocationEngine.activeRevocations(self)
  ]);

  const routeList = await RouteEngine.routesFor(nodeId);

  // The transport policy is the organisation's, bounded by the installation ceiling
  // and by each binary. A node with no organisation is in the default one, as the peer
  // query below already treats it.
  const orgPolicy = await query(
    'SELECT allowed_transports, require_hybrid FROM organizations WHERE id = $1',
    [self.organization_id || 'org-default'],
    'SELECT NULL AS allowed_transports, 0 AS require_hybrid',
    []
  );
  const transports = await TransportPolicyService.planFor(self, orgPolicy[0] ? orgPolicy[0].allowed_transports : null);

  // ADR 0036: the organisation's AmneziaWG parameters go to its own profile gateways that
  // report a listener, while the method is allowed, and to no other node.
  let awg = null;
  let vless = null;
  if (isPostgres() && Boolean(self.profile_gateway_endpoint) && self.device_kind !== 'profile') {
    const methods = await query(
      'SELECT allowed_access_methods, awg_params, vless_params FROM organizations WHERE id = $1',
      [self.organization_id || 'org-default'],
      'SELECT NULL AS allowed_access_methods, NULL AS awg_params, NULL AS vless_params',
      []
    );
    const org = methods[0];
    const params = org ? AccessMethodService.paramsOf(org) : null;
    if (
      params &&
      AccessMethodService.allowedOf(org).includes('amneziawg') &&
      AccessMethodService.gatewayServesAwg(self, params)
    ) {
      awg = { listen_port: self.awg_port, params };
    }
    // ADR 0036, vless-reality: the REALITY parameters, secret included, go to the organisation's own
    // gateway that reports a running terminator, while the method is allowed, and to no other node.
    const reality = org ? AccessMethodService.vlessParamsOf(org) : null;
    if (
      reality &&
      AccessMethodService.allowedOf(org).includes('vless-reality') &&
      AccessMethodService.gatewayRunsVless(self)
    ) {
      vless = {
        listen_port: self.vless_port,
        dest: reality.dest,
        server_names: reality.server_names,
        private_key: reality.private_key,
        short_ids: reality.short_ids
      };
    }
  }

  const revoked = new Set(revokedKeys.map((k) => String(k).toLowerCase()));
  const permitted = permittedPeerVIPs(policy);

  // A quarantined node is isolated in both directions. Its peers already drop it --
  // it is gone from their netmaps and from their compiled policy -- and sending it a
  // peer set would leave it holding keys and endpoints for a fleet that will not
  // answer it.
  const candidates = self.is_quarantined
    ? []
    : await query(
        // Same organisation only. The compiled policy already limits peers to it; this
        // keeps another tenant's keys and endpoints out of the document even if the
        // policy were ever to name one.
        `SELECT id, name, dns_name, public_key, overlay_ipv4, overlay_ipv6, endpoints, transport, daita_mode,
                transports_built, node_capabilities, relay_homes, relay_homes_reported_at,
                device_kind, COALESCE(pass_preshared_key, preshared_key) AS preshared_key, pass_ends_at,
                profile_gateway_endpoint, gateway_node_id, access_method, vless_uuid, role,
                user_id, person_user_id, compartment_id, connection_order, connection_forced, connection_locked, connection_owner_set
           FROM nodes
          WHERE id <> $1 AND is_quarantined = FALSE AND is_healthy = TRUE
            AND COALESCE(organization_id, 'org-default') = $2`,
        [nodeId, self.organization_id || 'org-default'],
        `SELECT id, name, dns_name, public_key, overlay_ipv4, overlay_ipv6, endpoints, transport, daita_mode,
                transports_built, node_capabilities, relay_homes, relay_homes_reported_at,
                'mesh' AS device_kind, NULL AS preshared_key, NULL AS pass_ends_at, NULL AS profile_gateway_endpoint, NULL AS gateway_node_id, 'wireguard' AS access_method, NULL AS vless_uuid, role,
                NULL AS user_id, NULL AS person_user_id, NULL AS compartment_id, NULL AS connection_order, 0 AS connection_forced,
                0 AS connection_locked, 0 AS connection_owner_set
           FROM nodes
          WHERE id <> ? AND is_quarantined = 0 AND is_healthy = 1
            AND COALESCE(organization_id, 'org-default') = ?`,
        [nodeId, self.organization_id || 'org-default']
      );

  const peers = [];
  // A subnet belongs to exactly one peer's allowed IPs. wireguard-go routes a prefix
  // to whichever peer claims it, so two peers claiming the same subnet is a silent
  // coin flip; the route's own priority order decides instead.
  const claimedSubnets = new Set();
  // A key is listed once. Two rows holding one key in two spellings would give the node
  // a document SetPeers refuses whole; the lowest id keeps the entry.
  const emittedKeys = new Set();

  // ADR 0029: a profile device is a peer of the one gateway that serves it
  // (ProfileGatewayService: the gateway assigned to it, else the organisation's default).
  // Every other node, other gateways included, reaches it through that gateway, so its
  // addresses join that gateway's allowed IPs below.
  //
  // The gateway relays; it is not a party to the traffic. So the peers it holds do not
  // follow its own policy alone: it serves every device assigned to it, and holds
  // every mesh node some device's own policy lets that device reach, or a rule naming
  // only a device and a server would connect nothing. What actually passes is decided
  // per packet: the gateway enforces each device's policy, which travels in the
  // device's entry (`acl`), and the server enforces its own. Listing a peer grants no
  // traffic -- the gateway's filter still applies its own policy to anything it sends
  // or receives itself.
  const selfIsGateway = Boolean(self.profile_gateway_endpoint) && self.device_kind !== 'profile';
  // Device addresses to route to each gateway: Map(gateway id -> allowed IPs).
  const routedThroughGateway = new Map();
  const routeTo = (gatewayId, ips) => {
    if (!gatewayId || gatewayId === self.id) return;
    const list = routedThroughGateway.get(gatewayId) || [];
    for (const ip of ips) if (!list.includes(ip)) list.push(ip);
    routedThroughGateway.set(gatewayId, list);
  };
  // Profile devices exist in PostgreSQL only.
  const servedBy =
    isPostgres() && !self.is_quarantined ? await ProfileGatewayService.resolver(self.organization_id) : null;
  const gatewayOf = (row) => (servedBy ? servedBy.of(row.gateway_node_id) : null);
  const sorted = candidates.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));

  const servedDevice = (row) => {
    if (row.device_kind !== 'profile') return null;
    // ADR 0090: a gateway that does not end a pass by its own clock gets none, however it came to serve it.
    if (row.pass_ends_at && gatewayOf(row) === self.id && !knows(Passes.CAPABILITY)) return null;
    const deviceKey = normalisePublicKeyHex(row.public_key);
    const psk = Buffer.from(String(row.preshared_key || ''), 'base64');
    if (!deviceKey || revoked.has(deviceKey.toLowerCase()) || psk.length !== 32) return null;
    const ips = [];
    if (row.overlay_ipv4) ips.push(`${row.overlay_ipv4}/32`);
    if (row.overlay_ipv6) ips.push(`${row.overlay_ipv6}/128`);
    return { deviceKey, psk, ips };
  };

  // ADR 0032: exits. The gateway learns each device's exit and holds the one mesh exit it
  // routes 0.0.0.0/0 to; that mesh exit learns the devices that leave through it and
  // routes them back to the gateway. Profile devices exist in PostgreSQL only.
  const selfMayBeExit = ExitService.EXIT_ROLES.includes(self.role) && self.device_kind !== 'profile';
  const exitPlan =
    isPostgres() && !self.is_quarantined && (selfIsGateway || selfMayBeExit)
      ? await ExitService.plan(self.organization_id, revoked)
      : null;
  // A gateway can be the mesh exit for another gateway's devices; its own devices leave
  // through it as `self`, never as exit clients.
  const gatewayExitClients = ExitService.exitClientsOf(self.id, exitPlan);
  // ADR 0032 addendum: app devices are direct clients of their exit. The exit lists them as peers and as
  // exit clients; the device lists its exit as a peer that routes everything.
  const appExitId =
    isPostgres() && !self.is_quarantined && self.device_kind !== 'profile'
      ? await ExitService.appExitOf(self.id, self.organization_id, revoked)
      : null;
  const appExitClients =
    isPostgres() && !self.is_quarantined && selfMayBeExit
      ? await ExitService.appClientsOf(self.id, self.organization_id, revoked)
      : [];
  const appClientIps = new Map(appExitClients.map((c) => [c.node_id, c.allowed_ips]));
  const exitClients = [...gatewayExitClients, ...appExitClients];

  // ADR 0061: whole home networks. Whoever may use one holds the device that carries it as a peer with the range of
  // the network, and that device holds them, or the gateway in front of them.
  const homePlan =
    isPostgres() && !self.is_quarantined ? await WholeNetwork.planOf(self.organization_id || 'org-default') : [];
  const carried = WholeNetwork.carriedBy(homePlan, self.id, ends);
  const lanClientIps = new Map(
    carried.flatMap((n) => n.clients).map((c) => [c.node_id, c.addresses.map((a) => `${a}/32`)])
  );
  // Map(node id -> the ranges this node sends there).
  const lanRanges = new Map();
  const reachHomesOf = (deviceId) => {
    for (const n of homePlan) {
      if (n.clients.has(deviceId) && n.carrier !== self.id) {
        lanRanges.set(n.carrier, (lanRanges.get(n.carrier) || new Set()).add(n.mapped));
      }
    }
  };
  if (self.device_kind !== 'profile') reachHomesOf(self.id);

  const devicePolicies = new Map();
  const deviceReach = new Set();
  const orderContext =
    selfIsGateway && isPostgres() ? await ConnectionOrderService.loadContext(self.organization_id) : null;
  if (selfIsGateway) {
    for (const row of sorted) {
      if (!servedDevice(row) || gatewayOf(row) !== self.id) continue;
      const devicePolicy = await AclEngine.compilePolicyFor(row.id, ends);
      devicePolicies.set(row.id, devicePolicy);
      reachHomesOf(row.id);
      for (const vip of permittedPeerVIPs(devicePolicy)) deviceReach.add(vip);
    }
  }
  // A device this node's policy permits -- or, on a gateway, the policy of a device it
  // serves -- is reached through the device's own gateway, whether or not this node may
  // talk to that gateway itself.
  for (const row of sorted) {
    const device = servedDevice(row);
    if (!device) continue;
    const vip = String(row.overlay_ipv4);
    if (permitted.has(vip) || deviceReach.has(vip)) routeTo(gatewayOf(row), device.ips);
    else if (lanClientIps.has(row.id)) routeTo(gatewayOf(row), lanClientIps.get(row.id));
  }
  // A device that leaves through this exit is reached through its gateway too.
  for (const client of gatewayExitClients) {
    const assignment = exitPlan.devices.get(client.node_id);
    routeTo(assignment && assignment.gateway_id, client.allowed_ips);
  }

  for (const row of sorted) {
    if (row.device_kind === 'profile') {
      const device = servedDevice(row);
      if (!device || !selfIsGateway || gatewayOf(row) !== self.id) continue;
      const { deviceKey, psk, ips: deviceIPs } = device;
      // The same key under two rows (two spellings) is listed once (H2).
      if (emittedKeys.has(deviceKey)) continue;
      emittedKeys.add(deviceKey);
      const deviceEntry = {
        node_id: row.id,
        public_key_hex: deviceKey.toLowerCase(),
        allowed_ips: sortAllowedIPs(deviceIPs),
        // A profile device speaks first; the gateway learns its address from
        // authenticated packets.
        endpoints: [],
        derp_region: null,
        keepalive_seconds: KEEPALIVE_SECONDS,
        allowed_transports: ['udp'],
        profile: true,
        preshared_key_hex: psk.toString('hex')
      };
      // ADR 0036: only AmneziaWG needs the gateway to know the method. A WebSocket device
      // reaches the gateway's ordinary WireGuard port through the tunnel server.
      if (row.access_method === 'amneziawg') deviceEntry.access_method = 'amneziawg';
      // vless-reality: the gateway serves the device as a virtual device and lists its uuid in
      // Xray's configuration. Only while the organisation still allows the method and this gateway
      // runs the terminator; otherwise the entry carries no uuid and the gateway serves nothing.
      if (row.access_method === 'vless-reality') {
        deviceEntry.access_method = 'vless-reality';
        if (vless && row.vless_uuid) deviceEntry.vless_uuid = String(row.vless_uuid);
      }
      // ADR 0037: the order this device walks and the scope it came from. Stock apps cannot walk
      // it (the profile is written for the first method); our own apps and the console read it.
      if (orderContext) {
        const order = ConnectionOrderService.netmapFields(orderContext, row);
        if (order.connection_order.length > 0) deviceEntry.connection_order = order.connection_order;
        deviceEntry.connection_origin = order.connection_origin;
      }
      if (row.pass_ends_at) deviceEntry.ends_at = endOf(row.pass_ends_at);
      if (devicePolicies.get(row.id)) deviceEntry.acl = devicePolicies.get(row.id);
      const exitAssignment = exitPlan && exitPlan.devices.get(row.id);
      if (exitAssignment) deviceEntry.exit = ExitService.exitEntry(exitAssignment);
      const homes = WholeNetwork.accessOf(homePlan, row.id, ends);
      if (homes.length > 0) deviceEntry.lan_access = homes;
      if (row.name) deviceEntry.name = row.name;
      // ADR 0034: the gateway answers mesh names for its devices from this entry.
      // The stored name is unique in the organisation (migration 053); it is kept as the label
      // and put under the search domain as it is now, so a changed domain does not leave a
      // device under the old one. A row without a stored name gets the computed one.
      const deviceDNS = meshNameOf({ ...row, search_domain: self.search_domain, org_slug: self.org_slug });
      if (deviceDNS) deviceEntry.dns_name = deviceDNS;
      peers.push(deviceEntry);
      continue;
    }

    const vip = String(row.overlay_ipv4);
    const ownTraffic = permitted.has(vip) || deviceReach.has(vip);
    const routesDevices = routedThroughGateway.has(row.id);
    // The mesh exit the gateway's devices leave through is held whatever the gateway's own
    // policy says, like a server a device may reach: it is a relay for them.
    const isMeshExit = selfIsGateway && exitPlan !== null && exitPlan.meshExitByGateway.get(self.id) === row.id;
    const isAppExit = appExitId !== null && appExitId === row.id;
    const isAppClient = appClientIps.has(row.id);
    const isLanClient = lanClientIps.has(row.id);
    const carriesHomes = lanRanges.has(row.id);
    if (!ownTraffic && !routesDevices && !isMeshExit && !isAppExit && !isAppClient && !isLanClient && !carriesHomes) {
      continue;
    }

    const keyHex = normalisePublicKeyHex(row.public_key);
    // A node whose stored key cannot be decoded cannot be a WireGuard peer. Sending
    // it would make SetPeers reject the whole document and leave the previous peer
    // set in place, which is a worse failure than one unreachable node.
    if (!keyHex) continue;
    if (revoked.has(keyHex.toLowerCase())) continue;
    if (emittedKeys.has(keyHex)) continue;

    // No transport both ends may use: the peer is not reachable, and listing it would
    // hand this node a key and endpoints it is not allowed to use.
    const pair = transports.peer(row);
    if (!pair) continue;
    // ADR 0050: the organisation may leave out the pairs that can only do a classical key exchange. Both documents do.
    const hybrid = TransportPolicyService.pairIsHybrid(self, row);
    if (!hybrid && orgPolicy[0]?.require_hybrid) continue;

    // A gateway this node may not talk to is held for the devices behind it only.
    const allowed = [];
    if (ownTraffic && row.overlay_ipv4) allowed.push(`${row.overlay_ipv4}/32`);
    if (ownTraffic && row.overlay_ipv6) allowed.push(`${row.overlay_ipv6}/128`);

    if (isMeshExit) allowed.push(...ExitService.FULL_TUNNEL);
    // The exit an app device chose: reached at its own addresses, and the route for everything else.
    if (isAppExit) {
      if (!ownTraffic && row.overlay_ipv4) allowed.push(`${row.overlay_ipv4}/32`);
      if (!ownTraffic && row.overlay_ipv6) allowed.push(`${row.overlay_ipv6}/128`);
      allowed.push(...ExitService.FULL_TUNNEL);
    }
    // An app device that leaves through this exit is a peer of it at its own addresses.
    if (isAppClient && !ownTraffic) allowed.push(...appClientIps.get(row.id));
    if (isLanClient && !ownTraffic && !isAppClient) allowed.push(...lanClientIps.get(row.id));
    if (carriesHomes) allowed.push(...lanRanges.get(row.id));

    for (const route of routeList) {
      if (!ownTraffic) break;
      const cidr = goIPNetToCidr(route.network_cidr);
      if (!cidr || claimedSubnets.has(cidr)) continue;
      const gateway = route.routing_peers.find((p) => p.is_healthy);
      if (!gateway || gateway.node_id !== row.id) continue;
      claimedSubnets.add(cidr);
      allowed.push(cidr);
    }

    // A UDP endpoint is sent only to a pair allowed to use UDP.
    const endpoints = pair.udp
      ? validateEndpoints(parseJsonColumn(row.endpoints, []))
          .endpoints.filter((e) => e.protocol === 'udp')
          .map((e) => e._rendered)
      : [];

    const peerEntry = {
      node_id: row.id,
      public_key_hex: keyHex.toLowerCase(),
      allowed_ips: sortAllowedIPs(allowed),
      endpoints,
      // No column records a DERP region for a node and nothing measures one. Null
      // says so; an invented "eu-central" would send every node to one relay.
      derp_region: null,
      keepalive_seconds: KEEPALIVE_SECONDS
    };

    if (row.transport && row.transport !== 'wireguard') {
      peerEntry.transport = row.transport;
    }
    if (row.daita_mode && row.daita_mode !== 'off') {
      peerEntry.daita_mode = row.daita_mode;
    }

    const peerDNS = computeDNSName(row.name, row.dns_name, searchDomain);
    if (peerDNS) {
      peerEntry.dns_name = peerDNS;
    }
    if (row.name) {
      peerEntry.name = row.name;
    }
    if (pair.allowed_transports) {
      peerEntry.allowed_transports = pair.allowed_transports;
    }
    if (pair.relay_homes) {
      peerEntry.relay_homes = pair.relay_homes;
    }
    // ADR 0050. Left out rather than false: an older node's document stays what it was.
    if (hybrid) {
      peerEntry.hybrid_handshake = true;
    }

    emittedKeys.add(keyHex);
    peers.push(peerEntry);
  }

  for (const [gatewayId, ips] of routedThroughGateway) {
    const gatewayEntry = peers.find((p) => p.node_id === gatewayId);
    if (gatewayEntry) {
      gatewayEntry.allowed_ips = sortAllowedIPs([...gatewayEntry.allowed_ips, ...ips]);
    }
  }

  const identities = await DevicePersonService.identitiesOf(self.organization_id, sorted, peers, revoked, (row) =>
    row.id === self.id ? null : gatewayOf(row)
  );

  const selfObj = {
    overlay_ipv4: self.overlay_ipv4,
    overlay_ipv6: self.overlay_ipv6,
    mtu: OVERLAY_MTU,
    listen_port: LISTEN_PORT
  };
  if (self.transport && self.transport !== 'wireguard') {
    selfObj.transport = self.transport;
  }
  if (self.daita_mode && self.daita_mode !== 'off') {
    selfObj.daita_mode = self.daita_mode;
  }
  const decoyPorts = await require('./DecoyService').portsOf(self);
  if (decoyPorts.length > 0) selfObj.decoy_ports = decoyPorts;
  const sharedScreen = await require('./ServiceAccess').screenOf(self, identities);
  if (sharedScreen) selfObj.shared_screen = sharedScreen;
  const lanShares = await require('./HomeNetwork').sharesOf(self);
  if (lanShares.length > 0) selfObj.lan_shares = lanShares;
  const doorPages = await require('./DoorPages').pagesFor(self);
  if (doorPages.length > 0) selfObj.door_pages = doorPages;
  const doorCertificate = await require('./DoorCertificates').forNode(self);
  if (doorCertificate) selfObj.door_certificate = doorCertificate;
  Object.assign(selfObj, await require('./Links').forNode(self));
  const nameFilter = await require('./NameFilter').forNode(self);
  if (nameFilter) selfObj.name_filter = nameFilter;
  const splitDns = await require('./SplitDns').forNode(self);
  if (splitDns) selfObj.split_dns = splitDns;
  if (self.router_port && !self.is_quarantined && require('./RouterPort').canAsk(self)) selfObj.router_port = true;
  if (carried.length > 0) selfObj.lan_networks = carried;
  const ownHomes = self.device_kind === 'profile' ? [] : WholeNetwork.accessOf(homePlan, self.id, ends);
  if (ownHomes.length > 0) selfObj.lan_access = ownHomes;
  if (awg) selfObj.awg = awg;
  if (vless) selfObj.vless = vless;

  const signedList = isPostgres()
    ? await SignedDeviceList.forNode(self.organization_id || 'org-default', parseJsonColumn(self.node_capabilities, []))
    : null;

  const hearsStandIn = isPostgres() && !self.is_quarantined && knows('stand-in-v1');
  const standIn = hearsStandIn ? await require('./StandInCalls').netmapPart(self.id) : undefined;
  const standInOver = hearsStandIn ? await require('./StandInCalls').netmapOver() : undefined;

  const asking = new Set([self.overlay_ipv4]);
  for (const row of sorted) if (devicePolicies.has(row.id)) asking.add(row.overlay_ipv4);
  const serviceNames = await ServiceNames.namesFor(self, asking, new Set(peers.map((p) => p.node_id)));

  const selfDNS = computeDNSName(self.name, self.dns_name, searchDomain);
  if (selfDNS) {
    selfObj.dns_name = selfDNS;
  }
  if (self.name) {
    selfObj.name = self.name;
  }

  return {
    version,
    unchanged: false,
    self: selfObj,
    peers,
    acl: policy,
    routes: routeList,
    revoked_keys: revokedForSelf.sort(),
    dns: {
      magic_dns: true,
      search_domains: [...new Set([searchDomain, self.old_search_domain, 'mesh', 'neronet'].filter(Boolean))],
      nameservers: ['100.64.0.1'],
      ...(serviceNames.length > 0 ? { services: serviceNames } : {})
    },
    ...(exitClients.length > 0 ? { exit_clients: exitClients } : {}),
    ...(appExitId ? { use_exit: appExitId } : {}),
    ...(signedList ? { membership_list: signedList } : {}),
    ...(identities.length > 0 ? { identities } : {}),
    ...(standIn ? { stand_in: standIn } : {}),
    ...(standInOver ? { stand_in_over: standInOver } : {}),
    max_staleness_seconds: MAX_STALENESS_SECONDS,
    ...transports.document
  };
}

// One change makes every node ask at about the same time. Each build takes several connections from the pool that also
// serves everything else, so only BUILDS run together and the rest wait in line. A node waits ten seconds for its
// answer: a build that would come later than that is refused at once, and one whose caller has gone is not made, or a
// large mesh would keep the server busy with answers nobody reads and never get a useful one.
const BUILDS = 4;
const LONGEST_WAIT_MS = Number(process.env.SOVEREIGN_NETMAP_WAIT_MS) || 7000; // overridable for the tests
let building = 0;
let buildMs = 20; // a moving average
const line = [];

function busy() {
  const err = new Error('too many netmaps are being built');
  err.status = 503;
  return err;
}

/** How many builds wait for their turn. */
const buildsWaiting = () => line.length;

/**
 * The netmap of a node, or null for an unknown one. Rejects with status 503 when the line is too long. `onHangUp`, for
 * a caller that can go away, is given a function to call when it does; the promise then rejects the same way.
 */
async function buildNetmap(nodeId, onHangUp = null) {
  if (building < BUILDS) {
    building++;
  } else {
    if ((line.length * buildMs) / BUILDS > LONGEST_WAIT_MS) throw busy();
    await new Promise((resolve, reject) => {
      const turn = { resolve };
      line.push(turn);
      onHangUp?.(() => {
        const at = line.indexOf(turn);
        if (at >= 0) {
          line.splice(at, 1);
          reject(busy());
        }
      });
    });
  }
  const begin = Date.now();
  try {
    return await compileNetmap(nodeId);
  } finally {
    buildMs += (Date.now() - begin - buildMs) / 16;
    // The place goes straight to the next in line.
    if (line.length > 0) line.shift().resolve();
    else building--;
  }
}

module.exports = {
  OVERLAY_MTU,
  overlayMtu,
  LISTEN_PORT,
  KEEPALIVE_SECONDS,
  MAX_STALENESS_SECONDS,
  ENDPOINT_DEBOUNCE_SECONDS,
  MAX_ENDPOINTS,
  MAX_ENDPOINT_LENGTH,
  getVersion,
  buildsWaiting,
  bumpVersion,
  validateEndpoints,
  recordEndpoints,
  buildNetmap,
  goIPNetToCidr,
  permittedPeerVIPs,
  meshNameOf
};
