const crypto = require('crypto');
const { publishTopologyEvent } = require('../services/TopologySync');
const express = require('express');
const router = express.Router();
const { getPgPool, transaction } = require('../db/index');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg, requireSuperAdmin } = require('../middleware/rbac');
const { readFleetState, readPostureCounts, LIVENESS_WINDOW_SECONDS } = require('../services/MetricsCollector');
const { COUNTRY_NAMES } = require('../utils/countries');
const AclEngine = require('../services/AclEngine');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const NetmapService = require('../services/NetmapService');
const { resolveMetricsScope, nodeVisibility } = require('../services/FleetVisibility');
const { readMetricHistory, counterRates, sameSources, trafficCoverage } = require('../services/ScopedMetricsHistory');
const PastStates = require('../services/PastStates');
const { forReader } = require('../services/AuditNames');
const PrivacyService = require('../services/PrivacyService');
const NativeMetrics = require('../services/NativeMetrics');
const ProfileHandshake = require('../services/ProfileHandshake');
const PeerPaths = require('../services/PeerPaths');
const ClientTransport = require('../services/ClientTransport');
const ProfileGatewayService = require('../services/ProfileGatewayService');
const { PROTOCOLS, FORMATS, canReach } = require('../services/SiemExporter');

// The compartment a node counts as being in, the same expression AclEngine compiles
// with: a node enrolled without one is in its organisation's default compartment.
const EFFECTIVE_COMPARTMENT = "COALESCE(n.compartment_id, 'cmp-' || COALESCE(n.organization_id, 'org-default'))";
// The gateway that serves a profile device (services/ProfileGatewayService.js); NULL for a mesh node.
const SERVING_GATEWAY = `CASE WHEN n.device_kind = 'profile' THEN ${ProfileGatewayService.servingGatewaySql('n')} END`;

router.use(authenticateToken);
router.use(resolveUserOrg);

router.get('/native-telemetry', async (req, res, next) => {
  try {
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const tier = req.user?.compartment_access || req.user?.access_tier || 'standard';
    return res.json(await require('../services/NativeTelemetry').read(tier, scope));
  } catch (err) {
    next(err);
  }
});

// The audit ledger, its checkpoints and its SIEM sinks are platform wide: events are
// not tagged with an organisation. Until they are, only the platform super-admin may
// read the ledger in bulk or change where it is sent. These routes checked nothing,
// so any signed-in user could export every tenant's audit trail, or add a SIEM sink
// and receive every future event.
//
// Roles that may change links between their organisation's nodes.
const TOPOLOGY_ROLES = new Set(['owner', 'admin', 'network_admin']);

// 1. Overview Statistics
//
// Every figure here is read from the fleet. The previous version returned constants
// for throughput (88.4 / 64.1 MB/s) and for the health score (98.4) regardless of
// what the nodes were doing, including when none of them were running, so the
// console reported a healthy loaded network against an empty database.
async function overviewHandler(req, res, next) {
  try {
    const accessTier = req.user?.compartment_access || req.user?.access_tier || 'standard';
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const state = await readFleetState(accessTier, scope);
    const native = await NativeMetrics.read(accessTier, scope);

    // Two consecutive samples give a rate. With fewer than two the rate is unknown,
    // and unknown is reported as null rather than as a plausible-looking number:
    // the console renders null as a dash, which is the honest thing to show.
    const rates = await deriveThroughput(accessTier, scope, native);

    // The Overview used to derive a "compliant" count as active minus quarantined,
    // which is a liveness figure wearing a compliance label. These three are counted
    // from what each node actually attested.
    const posture = await readPostureCounts(accessTier, scope.organizationId, scope.userId);

    return res.status(200).json({
      active_nodes: state.liveNodes,
      total_nodes: state.enrolledNodes,
      quarantined_nodes: state.quarantinedNodes,
      connected_users: state.activeUsers,
      active_users: state.activeUsers,
      total_bandwidth_rx_mb_s: rates.rxMbPerSec,
      total_bandwidth_tx_mb_s: rates.txMbPerSec,
      total_bandwidth_rx_bytes_s: rates.rx,
      total_bandwidth_tx_bytes_s: rates.tx,
      total_bandwidth_bytes:
        native.rxBytes === null ? null : (BigInt(native.rxBytes) + BigInt(native.txBytes)).toString(),
      total_rx_bytes: native.rxBytes,
      total_tx_bytes: native.txBytes,
      memory_runtime_sys_bytes: native.memoryBytes,
      traffic: native.traffic,
      country_distribution: await countryDistribution(accessTier, scope),
      posture_verified_compliant_nodes: posture.verified_compliant,
      posture_unverified_nodes: posture.unverified,
      posture_non_compliant_nodes: posture.non_compliant,
      // null when no node reported a measured CPU value. Nothing samples CPU on a
      // node yet, so this is null on every current deployment; 0 would read as an
      // idle fleet.
      avg_cpu_pct: state.cpuPct,
      avg_memory_pct: null,
      system_health: `${state.healthScore}%`,
      network_health_score: state.healthScore,
      liveness_window_seconds: LIVENESS_WINDOW_SECONDS
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Turns the two most recent cumulative samples into a rate.
 *
 * Returns nulls when there is not enough comparable history. An individual
 * counter reset invalidates that direction; a change of visible counter sources
 * requires a new baseline rather than counting a joining node's lifetime traffic.
 */
async function deriveThroughput(accessTier, scope, native) {
  const unknown = { rx: null, tx: null, rxMbPerSec: null, txMbPerSec: null };
  const rows = (await readMetricHistory(accessTier, scope, 1)).slice(-2).reverse();

  if (rows.length < 2) {
    return unknown;
  }

  const [latest, prior] = rows;
  if (!latest.is_recent || native.traffic.status !== 'measured' || !sameSources(latest.source_ids, native.sourceIds)) {
    return unknown;
  }

  const rates = counterRates(prior, latest);
  const toMbPerSec = (bytes) => (bytes === null ? null : Number((bytes / (1024 * 1024)).toFixed(2)));
  return { ...rates, rxMbPerSec: toMbPerSec(rates.rx), txMbPerSec: toMbPerSec(rates.tx) };
}

async function countryDistribution(accessTier = 'standard', scope = {}) {
  const dist = {};
  const pool = getPgPool();
  const visible = nodeVisibility(accessTier, scope);
  const q = await pool.query(
    `SELECT country_code, count(*) AS count FROM nodes n ${visible.join} WHERE ${visible.where} GROUP BY country_code`,
    visible.params
  );
  // Devices whose country nobody stated are one group, 'unknown', never an empty key.
  for (const r of q.rows) dist[r.country_code || 'unknown'] = parseInt(r.count, 10);
  return dist;
}

router.get('/', overviewHandler);
router.get('/overview', overviewHandler);

// 2. Bandwidth Timeseries
//
// Returns the samples the collector recorded. When there are none it returns an
// empty series rather than a synthetic ramp, so a fresh deployment shows that it
// has no history yet instead of a day of traffic that never happened.
// Ranges the console's selector offers. Anything else falls back to 24 hours rather
// than letting a caller ask for an unbounded scan of the table.
const RANGE_HOURS = { '1h': 1, '6h': 6, '24h': 24, '7d': 168 };

async function timeseriesHandler(req, res, next) {
  try {
    const hours = RANGE_HOURS[req.query.range] || 24;
    const accessTier = req.user?.compartment_access || req.user?.access_tier || 'standard';
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const metrics = await readMetricHistory(accessTier, scope, hours);

    // The stored counters are cumulative. The chart wants a rate, so each point is
    // the difference from the point before it; the first sample has no predecessor
    // and is therefore the baseline rather than a data point.
    const series = [];
    for (let i = 1; i < metrics.length; i++) {
      const prev = metrics[i - 1];
      const cur = metrics[i];
      const seconds = (new Date(cur.timestamp) - new Date(prev.timestamp)) / 1000;
      if (!(seconds > 0)) continue;

      const rates = counterRates(prev, cur);
      const rate = (bytes) => (bytes === null ? null : Number((bytes / (1024 * 1024)).toFixed(3)));

      series.push({
        timestamp: cur.timestamp,
        time: new Date(cur.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        rx: rate(rates.rx),
        tx: rate(rates.tx),
        rx_bytes_per_second: rates.rx,
        tx_bytes_per_second: rates.tx,
        rx_bytes: cur.total_bandwidth_rx,
        tx_bytes: cur.total_bandwidth_tx,
        memory_runtime_sys_bytes: cur.memory_runtime_sys_bytes,
        traffic: trafficCoverage(cur),
        active_nodes: cur.active_nodes,
        cpu_usage_pct: cur.cpu_usage_pct,
        memory_usage_mb: null,
        memory_usage_pct: cur.memory_usage_pct,
        health_score: cur.network_health_score
      });
    }

    if (req.path === '/bandwidth') {
      return res.status(200).json({ bandwidth_series: series });
    }
    return res.status(200).json(series);
  } catch (err) {
    next(err);
  }
}

router.get('/bandwidth', timeseriesHandler);
router.get('/timeseries', timeseriesHandler);

// The map of yesterday (ADR 0094): the changes of state of each visible device between ?from and ?to.
// Whoever runs the server can turn it off for everybody.
router.get('/past', async (req, res, next) => {
  try {
    const { show_past: shown, past_since: since } = await PrivacyService.settings();
    if (!shown) return res.status(403).json({ error: 'The past is turned off on this server', code: 'past_off' });
    const window = PastStates.readWindow(req.query);
    if (!window) {
      return res.status(400).json({ error: `from and to must be times, at most ${PastStates.MAX_HOURS} hours apart` });
    }
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const tier = req.user?.compartment_access || req.user?.access_tier || 'standard';
    return res.set('Cache-Control', 'no-store').json(await PastStates.read(tier, scope, window, since));
  } catch (err) {
    next(err);
  }
});

// 3. Geographic Distribution
//
// Built from the nodes that exist. The previous version walked a fixed list of six
// countries and reported at least one node in each, so the console showed presence
// in the United Kingdom and Canada on a fleet that had never had a node in either.
async function geoMatrixHandler(req, res, next) {
  try {
    const pool = getPgPool();
    const accessTier = req.user?.compartment_access || req.user?.access_tier || 'standard';
    const scope = await resolveMetricsScope(req.user, req.query.org_id);
    const visible = nodeVisibility(accessTier, scope, 1);

    const sql = `
      SELECT
        country_code,
        count(*) AS nodes,
        count(*) FILTER (WHERE role = 'RELAY') AS relays,
        count(*) FILTER (WHERE role = 'EXIT_BRIDGE') AS exits,
        count(*) FILTER (WHERE last_heartbeat > now() - make_interval(secs => $1)) AS live,
        avg(latency_ms) FILTER (WHERE latency_ms > 0) AS avg_latency
      FROM nodes n ${visible.join}
      WHERE ${visible.where}
      GROUP BY country_code
      ORDER BY count(*) DESC, country_code ASC`;

    const q = await pool.query(sql, [LIVENESS_WINDOW_SECONDS, ...visible.params]);
    const rows = q.rows;

    const matrix = rows.map((r) => {
      const nodes = Number(r.nodes);
      const live = Number(r.live);
      const latency =
        r.avg_latency === null || r.avg_latency === undefined ? null : Number(Number(r.avg_latency).toFixed(1));

      return {
        // Unknown is one row with a null code and no name; the console words it.
        country: r.country_code ? COUNTRY_NAMES[r.country_code] || r.country_code : null,
        code: r.country_code || null,
        unknown: !r.country_code,
        nodes,
        live,
        relays: Number(r.relays),
        exits: Number(r.exits),
        // Null means no node in this country has reported a measurement yet, which
        // is different from a measurement of zero.
        avg_latency: latency,
        status: live === 0 ? 'Offline' : live < nodes ? 'Degraded' : 'Online'
      };
    });

    return res.status(200).json(matrix);
  } catch (err) {
    next(err);
  }
}

router.get('/geo', geoMatrixHandler);
router.get('/geo-matrix', geoMatrixHandler);

function lastSeenAt(n) {
  const seen = n.device_kind === 'profile' ? n.last_handshake_at : n.last_heartbeat;
  return seen ? new Date(seen).toISOString() : null;
}

// 4. Topology (Global vs User-Scoped)
async function topologyHandler(req, res, next) {
  try {
    let visibleNodes = [];
    const pool = getPgPool();
    const accessTier = req.user.compartment_access || req.user.access_tier || 'standard';
    const hiddenClause = accessTier === 'root' ? '' : ' AND (c.is_hidden IS NULL OR c.is_hidden = FALSE)';

    const isSuperAdmin = req.user.role === 'super-admin';
    const orgRole = req.user.org_role || req.user.role;
    const isOrgPrivileged = ['owner', 'admin', 'network_admin', 'auditor'].includes(orgRole);

    if (isSuperAdmin && !req.query.org_id) {
      const qRes = await pool.query(
        `SELECT n.id, n.name, n.role, n.country_code, n.overlay_ipv4, n.is_healthy, n.is_quarantined, n.quarantine_reason, n.admission_hold, n.latency_ms, n.rtt_ms, n.rtt_measured_at, n.device_kind, (n.profile_gateway_endpoint IS NOT NULL) AS is_profile_gateway, ${SERVING_GATEWAY} AS gateway_node_id, n.last_heartbeat AS last_heartbeat, n.last_handshake_at, n.user_id, n.organization_id, n.client_transport_method, n.client_transport_since, n.client_udp_failed_reason, n.client_exit_state, n.client_transport_reported_at, ${EFFECTIVE_COMPARTMENT} AS compartment_id, c.name AS compartment_name, COALESCE(c.is_hidden, FALSE) AS is_ghost_vault FROM nodes n LEFT JOIN compartments c ON c.id = ${EFFECTIVE_COMPARTMENT} WHERE 1=1 ${hiddenClause} ORDER BY n.created_at ASC`
      );
      visibleNodes = qRes.rows;
    } else if (isOrgPrivileged || isSuperAdmin) {
      const orgId = isSuperAdmin ? req.query.org_id : req.user.organization_id || 'org-default';
      const qRes = await pool.query(
        `SELECT n.id, n.name, n.role, n.country_code, n.overlay_ipv4, n.is_healthy, n.is_quarantined, n.quarantine_reason, n.admission_hold, n.latency_ms, n.rtt_ms, n.rtt_measured_at, n.device_kind, (n.profile_gateway_endpoint IS NOT NULL) AS is_profile_gateway, ${SERVING_GATEWAY} AS gateway_node_id, n.last_heartbeat AS last_heartbeat, n.last_handshake_at, n.user_id, n.organization_id, n.client_transport_method, n.client_transport_since, n.client_udp_failed_reason, n.client_exit_state, n.client_transport_reported_at, ${EFFECTIVE_COMPARTMENT} AS compartment_id, c.name AS compartment_name, COALESCE(c.is_hidden, FALSE) AS is_ghost_vault FROM nodes n LEFT JOIN compartments c ON c.id = ${EFFECTIVE_COMPARTMENT} WHERE n.organization_id = $1 ${hiddenClause} ORDER BY n.created_at ASC`,
        [orgId]
      );
      visibleNodes = qRes.rows;
    } else {
      const qRes = await pool.query(
        `SELECT n.id, n.name, n.role, n.country_code, n.overlay_ipv4, n.is_healthy, n.is_quarantined, n.quarantine_reason, n.admission_hold, n.latency_ms, n.rtt_ms, n.rtt_measured_at, n.device_kind, (n.profile_gateway_endpoint IS NOT NULL) AS is_profile_gateway, ${SERVING_GATEWAY} AS gateway_node_id, n.last_heartbeat AS last_heartbeat, n.last_handshake_at, n.user_id, n.organization_id, n.client_transport_method, n.client_transport_since, n.client_udp_failed_reason, n.client_exit_state, n.client_transport_reported_at, ${EFFECTIVE_COMPARTMENT} AS compartment_id, c.name AS compartment_name, COALESCE(c.is_hidden, FALSE) AS is_ghost_vault FROM nodes n LEFT JOIN compartments c ON c.id = ${EFFECTIVE_COMPARTMENT} WHERE n.user_id = $1 ${hiddenClause} ORDER BY n.created_at ASC`,
        [req.user.id]
      );
      visibleNodes = qRes.rows;
    }

    const nodes = visibleNodes.map((n) => ({
      id: n.id,
      name: n.name,
      role: n.role,
      country: n.country_code || null,
      overlay_ipv4: n.overlay_ipv4,
      is_healthy: Boolean(n.is_healthy),
      is_quarantined: Boolean(n.is_quarantined),
      quarantine_reason: n.quarantine_reason || null,
      // Why the device is not admitted (ADR 0045), so that the map does not draw a waiting one as blocked.
      admission_hold: n.admission_hold || null,
      // The heartbeat's round trip to the console, not how fast the device answers.
      latency_ms: Number(n.latency_ms) > 0 ? Number(n.latency_ms) : null,
      // A ping from the serving gateway: null when none was sent or the device did not reply,
      // with the time of the sample so the console can show its age (ADR 0042).
      rtt_ms: n.rtt_ms === null || n.rtt_ms === undefined ? null : Number(n.rtt_ms),
      rtt_measured_at: n.rtt_measured_at ? new Date(n.rtt_measured_at).toISOString() : null,
      compartment_id: n.compartment_id || null,
      compartment_name: n.compartment_name || 'Default Mesh',
      is_ghost_vault: Boolean(n.is_ghost_vault),
      // What kind of device the row is, whether it serves the organisation's profile
      // devices, and when it was last heard from (null when it never was). Never the
      // gateway endpoint, a key or a PSK.
      device_kind: n.device_kind || 'mesh',
      is_profile_gateway: Boolean(n.is_profile_gateway),
      // The gateway a profile device goes through (an id, never its endpoint); null otherwise.
      gateway_node_id: n.device_kind === 'profile' ? n.gateway_node_id || null : null,
      // A profile device never heartbeats: it was last seen at its last handshake with
      // the gateway, as the gateway reported it (services/ProfileHandshake.js).
      last_seen_at: lastSeenAt(n),
      handshake_status: n.device_kind === 'profile' ? ProfileHandshake.status(n.last_handshake_at) : null,
      // The device's own word about its connection method and its exit: its owner and administrators only.
      client_transport: ClientTransport.canSee(req.user, n) ? ClientTransport.view(n) : null
    }));

    // Links are the paths the policy permits, compiled by the same engine that
    // hands each node its ACLs, so the view and the enforcement cannot disagree.
    //
    // What was here before was a full mesh of the first ten nodes with an rtt_ms of
    // (a.latency + b.latency) / 2 — the mean of two nodes' round trips to the
    // control plane, which is not the round trip between them and was labelled as
    // if it were. Nodes do not probe each other, so no per-link latency is reported.
    const { links, policyIsOpen } = await compileTopologyLinks(nodes);

    return res.status(200).json({
      nodes,
      links,
      total_nodes: nodes.length,
      // True while the organisation's open default is in force: it is open and no
      // ACCEPT rule has turned the policy into an allow-list yet (DROP rules only
      // carve pairs out of it). The console says so rather than presenting a full
      // mesh as a configured one.
      policy_is_open: policyIsOpen,
      mesh_scope: req.user.role === 'super-admin' ? 'global' : 'user_isolated'
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Derives the edges of the topology from the compiled ACL policy.
 *
 * One compile per node is the same work the control plane does when a node syncs,
 * and it is bounded by the number of nodes the caller can see. An edge is one per
 * unordered pair: A permitted to reach B and B permitted to reach A is one line on
 * screen, not two.
 *
 * The compiled lists are read with NetmapService.permittedPeerVIPs, the same first-
 * match reading pkg/acl applies, so a pair is drawn live exactly when the netmap
 * gives the two nodes each other's keys. Reading "is there an ACCEPT entry" instead
 * drew a cut pair as connected, because an open organisation compiles its default
 * ACCEPT after the DROP that wins.
 *
 *   live   the policy permits traffic in at least one direction
 *   cut    it permits none, and a DROP names the pair: an operator took it away
 *   absent it permits none and nothing names it: an allow-list that never granted
 *          it. Not drawn, or a deny organisation of a thousand nodes would be a
 *          thousand nodes of red lines.
 *
 * mesh_link_configs still supplies the transport label; it no longer decides
 * whether a pair is shown as connected, because nothing in the data plane reads it.
 */
async function compileTopologyLinks(nodes) {
  const pool = getPgPool();
  const cfgMap = new Map();
  try {
    const cfgRes = await pool.query(
      'SELECT source_node_id, target_node_id, mode, relay_id, is_visible FROM mesh_link_configs'
    );
    for (const r of cfgRes.rows) {
      cfgMap.set(`${r.source_node_id}|${r.target_node_id}`, r);
      cfgMap.set(`${r.target_node_id}|${r.source_node_id}`, r);
    }
  } catch {
    // Ignore in environments without table
  }

  const permittedBy = new Map();
  const droppedBy = new Map();
  let policyIsOpen = false;

  for (const node of nodes) {
    const policy = await AclEngine.compilePolicyFor(node.id);
    if (!policy) continue;

    const entries = [...policy.outbound_rules, ...policy.inbound_rules];
    // The open default is compiled as non-directional allow-alls.
    if (entries.some((r) => r.is_directional === false)) {
      policyIsOpen = true;
    }

    permittedBy.set(node.id, NetmapService.permittedPeerVIPs(policy));
    droppedBy.set(
      node.id,
      new Set(
        entries
          .filter((r) => String(r.action).toUpperCase() === 'DROP' && r.allowed_peer_vip)
          .map((r) => String(r.allowed_peer_vip))
      )
    );
  }

  const names = (fromId, toVip, sets) => Boolean(toVip) && Boolean(sets.get(fromId)?.has(toVip));

  const pathBetween = await PeerPaths.between(nodes.map((n) => n.id));
  const links = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const u = nodes[i];
      const v = nodes[j];

      const live = names(u.id, v.overlay_ipv4, permittedBy) || names(v.id, u.overlay_ipv4, permittedBy);
      const cut = !live && (names(u.id, v.overlay_ipv4, droppedBy) || names(v.id, u.overlay_ipv4, droppedBy));
      if (!live && !cut) continue;

      const cfg = cfgMap.get(`${u.id}|${v.id}`);
      links.push({
        source: u.id,
        target: v.id,
        protocol: 'WG',
        mode: cfg ? cfg.mode : 'direct',
        relay_id: cfg ? cfg.relay_id : null,
        // How the two reach each other now, as they report it, and through which relay; mode and
        // relay_id above are a label somebody chose.
        ...pathBetween(u.id, v.id),
        is_visible: live
      });
    }
  }

  return { links, policyIsOpen };
}

router.get('/topology', topologyHandler);

// GET /api/stats/topology/links
router.get('/topology/links', async (req, res, next) => {
  try {
    const pool = getPgPool();
    const q =
      req.user.role === 'super-admin'
        ? await pool.query('SELECT * FROM mesh_link_configs ORDER BY updated_at DESC')
        : await pool.query(
            `SELECT l.* FROM mesh_link_configs l JOIN nodes n ON n.id = l.source_node_id
              WHERE n.organization_id = $1 ORDER BY l.updated_at DESC`,
            [req.user.organization_id]
          );
    return res.status(200).json({ links: q.rows });
  } catch (err) {
    next(err);
  }
});

// Platform wide: it clears every isolation rule in every organisation.
router.post('/topology/reconnect-all', requireSuperAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    await pool.query('UPDATE mesh_link_configs SET is_visible = TRUE, updated_at = NOW()');
    await pool.query("DELETE FROM acl_rules WHERE description = 'Node explicit isolation'");
    await pool.query("UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl'");
    await publishTopologyEvent({ event: 'TOPOLOGY_ALL_RECONNECTED', timestamp: new Date().toISOString() }).catch(
      () => {}
    );
    return res.status(200).json({ success: true, message: 'All mesh links reconnected successfully' });
  } catch (err) {
    next(err);
  }
});

const ISOLATION = 'Node explicit isolation';

/**
 * Cuts two devices apart, or takes that cut away: one rule per direction, ahead of every rule
 * that allows something, because the first match decides and behind one of those the cut would be
 * a claim and not a fact. A disabled rule counts too: it can be switched on later.
 *
 * Only the organisation's own rules are touched. The platform's administrator also clears the
 * ones without an organisation, which older versions wrote for devices that name none.
 *
 * False, and nothing written, when an allowing rule already has the first order number. Throws
 * the policy guard's refusal when the change would break a saved assertion.
 */
async function setIsolation(aVip, bVip, { organizationId, cut, platformWide }) {
  return AclPolicyGuard.withPolicyLock(async () => {
    const pool = getPgPool();
    const old = await pool.query(
      `SELECT id, organization_id FROM acl_rules
        WHERE description = $3 AND (organization_id = $4 OR ($5::boolean AND organization_id IS NULL))
          AND ((source_cidr = $1 AND destination_cidr = $2) OR (source_cidr = $2 AND destination_cidr = $1))`,
      [`${aVip}/32`, `${bVip}/32`, ISOLATION, organizationId, platformWide]
    );
    const removedIds = old.rows.map((r) => r.id);

    let rules = [];
    if (cut) {
      const { rows } = await pool.query(
        `SELECT MIN(priority) AS first FROM acl_rules
          WHERE UPPER(action) <> 'DROP' AND (organization_id = $1 OR organization_id IS NULL)`,
        [organizationId]
      );
      const priority = rows[0].first === null ? 5 : Math.min(5, Number(rows[0].first) - 1);
      if (priority < 1) return false;
      const drop = (from, to) =>
        AclPolicyGuard.normalizeRule(
          {
            id: `acl-iso-${crypto.randomBytes(6).toString('hex')}`,
            priority,
            source_cidr: `${from}/32`,
            destination_cidr: `${to}/32`,
            action: 'DROP',
            description: ISOLATION
          },
          organizationId
        );
      rules = [drop(aVip, bVip), drop(bVip, aVip)];
    }
    if (removedIds.length === 0 && rules.length === 0) return true;

    await AclPolicyGuard.assertChangeAllowed({
      kind: 'replace',
      removedIds,
      rules,
      // Null reaches every organisation, as a rule of the whole platform does.
      organizationId: old.rows.some((r) => r.organization_id === null) ? null : organizationId
    });
    await transaction(async (client) => {
      await client.query('DELETE FROM acl_rules WHERE id = ANY($1::varchar[])', [removedIds]);
      for (const rule of rules) await AclEngine.createRule(rule, { organizationId, client, bump: false });
    });
    return true;
  });
}

router.post('/topology/link', async (req, res, next) => {
  try {
    const source_node_id = req.body.source_node_id || req.body.sourceNode || req.body.source;
    const target_node_id = req.body.target_node_id || req.body.targetNode || req.body.target;
    const mode = req.body.mode || 'direct';
    const relay_id = req.body.relay_id || req.body.relayId || req.body.derpRegion || null;
    const is_visible =
      req.body.is_visible !== undefined
        ? Boolean(req.body.is_visible)
        : req.body.visibility !== undefined
          ? Boolean(req.body.visibility)
          : true;

    if (!source_node_id || !target_node_id) {
      return res.status(400).json({ error: 'source_node_id and target_node_id are required' });
    }
    const pool = getPgPool();

    // Both ends must belong to the caller's organisation, and the caller must be one
    // of the roles that manage its network. Without this any user could cut traffic
    // between any two nodes on the platform.
    const endsRes = await pool.query(
      'SELECT id, organization_id, overlay_ipv4 FROM nodes WHERE id = ANY($1::varchar[])',
      [[String(source_node_id), String(target_node_id)]]
    );
    const ends = endsRes.rows;
    const bothExist = ends.length === 2 || (ends.length === 1 && source_node_id === target_node_id);
    if (req.user.role !== 'super-admin') {
      if (!TOPOLOGY_ROLES.has(req.user.org_role)) {
        return res.status(403).json({ error: 'Forbidden: insufficient organizational role permissions' });
      }
      if (!bothExist || ends.some((n) => n.organization_id !== req.user.organization_id)) {
        return res.status(404).json({ error: 'Node not found' });
      }
    } else if (!bothExist) {
      return res.status(404).json({ error: 'Node not found' });
    }
    // A device that names no organisation is in the default one, as everywhere else.
    const linkOrgId = ends[0].organization_id || 'org-default';
    // A link's mode is a label for the topology view; it does not change how the two
    // nodes reach each other. 'openvpn' is gone: there is no OpenVPN transport.
    const validModes = ['direct', 'derp', 'onion'];
    const chosenMode = validModes.includes(mode) ? mode : 'direct';
    const visible = Boolean(is_visible);

    const vipOf = (id) => ends.find((n) => n.id === String(id))?.overlay_ipv4;
    const [aVip, bVip] = [vipOf(source_node_id), vipOf(target_node_id)];
    if (aVip && bVip) {
      const written = await setIsolation(aVip, bVip, {
        organizationId: linkOrgId,
        cut: !visible,
        platformWide: req.user.role === 'super-admin'
      });
      if (!written) {
        return res.status(409).json({
          error: 'no_free_order',
          code: 'no_free_order',
          message: 'A rule that allows has order 1, so nothing can come before it. Give it a higher number first.'
        });
      }
    }

    const id1 = `lnk-${crypto.randomBytes(8).toString('hex')}`;
    const id2 = `lnk-${crypto.randomBytes(8).toString('hex')}`;

    await pool.query(
      `INSERT INTO mesh_link_configs (id, source_node_id, target_node_id, mode, relay_id, is_visible, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (source_node_id, target_node_id)
       DO UPDATE SET mode = $4, relay_id = $5, is_visible = $6, updated_at = NOW()`,
      [id1, source_node_id, target_node_id, chosenMode, relay_id || null, visible]
    );

    await pool.query(
      `INSERT INTO mesh_link_configs (id, source_node_id, target_node_id, mode, relay_id, is_visible, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (source_node_id, target_node_id)
       DO UPDATE SET mode = $4, relay_id = $5, is_visible = $6, updated_at = NOW()`,
      [id2, target_node_id, source_node_id, chosenMode, relay_id || null, visible]
    );

    await pool.query("UPDATE mesh_epochs SET epoch = epoch + 1, updated_at = NOW() WHERE name = 'acl'");

    await publishTopologyEvent({
      event: 'TOPOLOGY_LINK_CONFIG_UPDATED',
      // Without it the event reached only the platform super-admin: the socket sends
      // an event with no organisation to nobody else.
      organization_id: linkOrgId,
      source_node_id,
      target_node_id,
      mode: chosenMode,
      relay_id: relay_id || null,
      is_visible: visible,
      timestamp: new Date().toISOString()
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      link: {
        source_node_id,
        target_node_id,
        mode: chosenMode,
        relay_id: relay_id || null,
        is_visible: visible
      }
    });
  } catch (err) {
    // The same answer the rules API gives for a save that breaks a saved assertion.
    if (err.failures) return res.status(409).json({ error: 'policy_tests_failed', failures: err.failures });
    next(err);
  }
});

// 5. Audit Logs / Events
const SIGN_INS = "'AUTH_LOGIN', 'AUTH_SSO_LOGIN_SUCCESS', 'AUTH_LOGOUT'";

/** What is told of an entry about something that is hidden from the reader. */
const UNTOLD = { target_id: null, message: 'About something hidden', metadata_json: null, ip_address: null };

async function auditLogsHandler(req, res, next) {
  try {
    // Was a hardcoded 100 with the caller's ?limit ignored, so a console asking for
    // more silently got a truncated ledger and no indication it had been cut.
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 1000);

    // Who came and went: most of a quiet log.
    const kinds = req.query.sign_ins === '0' ? `AND event_type NOT IN (${SIGN_INS})` : '';

    let rows = [];
    const pool = getPgPool();
    if (req.user.role === 'super-admin') {
      const qRes = await pool.query(
        `SELECT * FROM audit_events WHERE TRUE ${kinds} ORDER BY created_at DESC, id DESC LIMIT $1`,
        [limit]
      );
      rows = qRes.rows;
    } else {
      const organizationWide = ['owner', 'admin', 'auditor'].includes(req.user.org_role);
      const qRes = await pool.query(
        `SELECT * FROM audit_events
         WHERE canonical_version = 3 AND organization_id = $1
           AND ($2::boolean OR actor_user_id = $3) ${kinds}
         ORDER BY created_at DESC, id DESC LIMIT $4`,
        [req.user.organization_id || 'org-default', organizationWide, req.user.id, limit]
      );
      rows = qRes.rows;
    }
    const { names, hidden } = await forReader(
      rows,
      req.user.compartment_access || req.user.access_tier || 'standard',
      { organizationId: req.user.role === 'super-admin' ? undefined : req.user.organization_id || 'org-default' },
      (r) => parseDetails(r.metadata_json)
    );

    // The place in the chain and its fingerprint. Only for the platform's administrator: the
    // numbering is shared, so it would tell one organisation how busy the others are.
    const chain = (r) =>
      req.user.role === 'super-admin' && r.sequence_num !== null && r.sequence_num !== undefined
        ? { sequence_num: Number(r.sequence_num), prev_hash: r.prev_hash, entry_hash: r.entry_hash }
        : {};

    // The entry stays as it is, with its place in the chain. Only what this reader is told of it changes.
    // A device that did something itself stands there with its name.
    const told = (r) =>
      hidden.has(r.id) ? { ...r, ...UNTOLD, actor_username: r.actor_user_id ? r.actor_username : null } : r;

    const logs = rows.map(told).map((r) => ({
      ...chain(r),
      id: `audit-${r.id.toString().padStart(4, '0')}`,
      timestamp: r.created_at,
      // The console reads created_at and actor_username, the column names. Both
      // were renamed on the way out and only the renamed forms were sent, so the
      // date and actor columns rendered empty.
      created_at: r.created_at,
      actor: r.actor_username || 'system',
      actor_username: r.actor_username || 'system',
      actor_user_id: r.actor_user_id,
      organization_id: r.organization_id,
      canonical_version: r.canonical_version,
      action: r.event_type,
      event_type: r.event_type,
      resource: r.target_id || r.target_type || 'system',
      target_id: r.target_id,
      target_type: r.target_type,
      // Null when it has none, or when it is gone and nothing wrote its name down.
      target_name: names.get(r.id) ?? null,
      ...(hidden.has(r.id) ? { hidden: true } : {}),
      severity: r.severity,
      status: r.severity === 'error' ? 'failed' : 'success',
      message: r.message,
      ip_address: r.ip_address,
      // r.metadata does not exist; the column is metadata_json. Reading the wrong
      // name first meant the fallback did the work and a JSON string was never
      // parsed, so details arrived as text where an object was expected.
      details: parseDetails(r.metadata_json)
    }));

    return res.status(200).json({ audit_logs: logs, total: logs.length });
  } catch (err) {
    next(err);
  }
}

function parseDetails(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    // Keep it rather than losing it: an audit record's metadata is evidence.
    return { unparsed: String(value) };
  }
}

router.get('/audit-logs', auditLogsHandler);
router.get('/events', auditLogsHandler);
router.get('/logs', auditLogsHandler);

// WP-301: Cryptographic Chain Verification Endpoint
router.get('/verify', requireSuperAdmin, async (req, res, next) => {
  try {
    const { AuditChainService } = require('../services/AuditChainService');
    const fromSeq = req.query.from ? Number(req.query.from) : 1;
    const toSeq = req.query.to ? Number(req.query.to) : null;

    const report = await AuditChainService.verifyChain({
      fromSequence: fromSeq,
      toSequence: toSeq
    });

    return res.status(200).json({ verification: report });
  } catch (err) {
    next(err);
  }
});

// WP-301: Checkpoints Endpoints
router.post('/checkpoints', requireSuperAdmin, async (req, res, next) => {
  try {
    const { AuditChainService } = require('../services/AuditChainService');
    const checkpoint = await AuditChainService.createCheckpoint();
    return res.status(201).json({ checkpoint });
  } catch (err) {
    next(err);
  }
});

router.get('/checkpoints', requireSuperAdmin, async (req, res, next) => {
  try {
    const { AuditChainService } = require('../services/AuditChainService');
    const pool = getPgPool();
    const qRes = await pool.query('SELECT * FROM audit_checkpoints ORDER BY created_at DESC LIMIT 50');
    return res.status(200).json({
      checkpoints: qRes.rows,
      public_key: Buffer.from(AuditChainService.getPublicKey()).toString('base64')
    });
  } catch (err) {
    next(err);
  }
});

// WP-301 & WP-408: SIEM Destinations
router.get('/siem', requireSuperAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const qRes = await pool.query('SELECT * FROM audit_siem_destinations ORDER BY created_at DESC');
    return res.status(200).json({ destinations: qRes.rows });
  } catch (err) {
    next(err);
  }
});

/** Why a destination cannot be saved as asked, or null; what a change leaves out is not looked at. */
function siemProblem({ protocol, format }) {
  if (protocol !== undefined && !PROTOCOLS.includes(protocol)) return `protocol must be one of ${PROTOCOLS.join(', ')}`;
  if (format !== undefined && !Object.hasOwn(FORMATS, format))
    return `format must be one of ${Object.keys(FORMATS).join(', ')}`;
  return null;
}

const UNREADABLE_ADDRESS = {
  error: 'endpoint must be host:port, [IPv6 address]:port, or a web address for a webhook',
  code: 'unreadable_address'
};

router.post('/siem', requireSuperAdmin, async (req, res, next) => {
  try {
    const { id, name, protocol, endpoint, format = 'rfc5424' } = req.body || {};
    if (!name || !protocol || !endpoint) {
      return res.status(400).json({ error: 'name, protocol, and endpoint are required' });
    }
    const problem = siemProblem({ protocol, format });
    if (problem) return res.status(400).json({ error: problem });
    if (!canReach(protocol, endpoint)) return res.status(400).json(UNREADABLE_ADDRESS);
    const destId = id || `siem-${Date.now()}`;
    const pool = getPgPool();
    const qRes = await pool.query(
      `INSERT INTO audit_siem_destinations (id, name, protocol, endpoint, format, enabled)
       VALUES ($1, $2, $3, $4, $5, TRUE)
       RETURNING *`,
      [destId, name, protocol, endpoint, format]
    );
    return res.status(201).json({ destination: qRes.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.put('/siem/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const { name, protocol, endpoint, format, enabled } = req.body || {};
    const problem = siemProblem({ protocol, format });
    if (problem) return res.status(400).json({ error: problem });
    const pool = getPgPool();
    const existing = await pool.query('SELECT * FROM audit_siem_destinations WHERE id = $1', [req.params.id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: `SIEM destination ${req.params.id} not found` });
    }
    const cur = existing.rows[0];
    const newName = name !== undefined ? name : cur.name;
    const newProto = protocol !== undefined ? protocol : cur.protocol;
    const newEndpoint = endpoint !== undefined ? endpoint : cur.endpoint;
    const newFormat = format !== undefined ? format : cur.format;
    // One saved before addresses were looked at can still be renamed or switched off.
    if ((protocol !== undefined || endpoint !== undefined) && !canReach(newProto, newEndpoint)) {
      return res.status(400).json(UNREADABLE_ADDRESS);
    }
    const newEnabled = enabled !== undefined ? Boolean(enabled) : cur.enabled;

    const qRes = await pool.query(
      `UPDATE audit_siem_destinations
       SET name = $1, protocol = $2, endpoint = $3, format = $4, enabled = $5
       WHERE id = $6
       RETURNING *`,
      [newName, newProto, newEndpoint, newFormat, newEnabled, req.params.id]
    );
    return res.status(200).json({ destination: qRes.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.delete('/siem/:id', requireSuperAdmin, async (req, res, next) => {
  try {
    const pool = getPgPool();
    const qRes = await pool.query('DELETE FROM audit_siem_destinations WHERE id = $1 RETURNING id', [req.params.id]);
    if (qRes.rows.length === 0) {
      return res.status(404).json({ error: `SIEM destination ${req.params.id} not found` });
    }
    return res.status(200).json({ success: true, deleted: req.params.id });
  } catch (err) {
    next(err);
  }
});

/** A cell a spreadsheet shows as text: it takes one that begins like a formula for a formula. */
const csvText = (value) =>
  `"${String(value ?? '')
    .replace(/^[=+\-@\t\r]/, "'$&")
    .replace(/"/g, '""')}"`;

// WP-408: Compliance Export Endpoint
router.get('/export', requireSuperAdmin, async (req, res, next) => {
  try {
    const { AuditChainService } = require('../services/AuditChainService');
    const pool = getPgPool();
    const format = (req.query.format || 'json').toLowerCase();
    const limit = req.query.limit ? Number(req.query.limit) : 1000;

    const qRes = await pool.query('SELECT * FROM audit_events ORDER BY sequence_num ASC LIMIT $1', [limit]);
    const events = qRes.rows;
    const verification = await AuditChainService.verifyChain();

    if (format === 'csv') {
      const headers = [
        'sequence_num',
        'created_at',
        'event_type',
        'severity',
        'actor_username',
        'target_id',
        'message',
        'entry_hash',
        'prev_hash',
        'ip_address'
      ];
      const lines = [headers.join(',')];
      for (const e of events) {
        lines.push(
          [
            e.sequence_num,
            ...[
              e.created_at,
              e.event_type,
              e.severity,
              e.actor_username,
              e.target_id,
              e.message,
              e.entry_hash,
              e.prev_hash,
              e.ip_address
            ].map(csvText)
          ].join(',')
        );
      }
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="neronet_audit_compliance_${Date.now()}.csv"`);
      return res.status(200).send(lines.join('\n'));
    }

    return res.status(200).json({
      export_timestamp: new Date().toISOString(),
      chain_verification: verification,
      total_exported: events.length,
      events
    });
  } catch (err) {
    next(err);
  }
});

// WP-306: Disaster Recovery Backup Proof Endpoints
router.get('/recovery-proof/latest', requireSuperAdmin, async (req, res, next) => {
  try {
    const { BackupRecoveryProofService } = require('../services/BackupRecoveryProofService');
    const pool = getPgPool();
    const latest = await BackupRecoveryProofService.getLatestProof(pool);
    return res.status(200).json({ proof: latest });
  } catch (err) {
    next(err);
  }
});

router.post('/recovery-proof/verify', async (req, res, next) => {
  try {
    if (req.user?.role !== 'super-admin') {
      return res.status(403).json({ error: 'Forbidden: only super-admin can trigger disaster recovery verification' });
    }

    const { targetDbUrl } = req.body || {};
    if (typeof targetDbUrl !== 'string' || !targetDbUrl.trim()) {
      return res.status(400).json({ error: 'targetDbUrl is required and must name a separate restored database' });
    }
    try {
      const url = new URL(targetDbUrl);
      if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw new Error('Invalid protocol');
    } catch {
      return res.status(400).json({ error: 'targetDbUrl must be a PostgreSQL connection URL' });
    }
    const { BackupRecoveryProofService } = require('../services/BackupRecoveryProofService');
    const { Pool } = require('pg');
    const pool = getPgPool();

    const targetPool = new Pool({ connectionString: targetDbUrl.trim(), connectionTimeoutMillis: 10000 });

    try {
      const proof = await BackupRecoveryProofService.verifyRestoredDatabase({
        sourcePool: pool,
        targetPool,
        actorUserId: req.user.id
      });
      return res.status(201).json({ proof });
    } finally {
      await targetPool.end().catch(() => {});
    }
  } catch (err) {
    if (err.code === 'DR_INVALID_TARGET') return res.status(400).json({ error: err.message });
    next(err);
  }
});

// WP-307: High Availability Distributed Leadership Status
router.get('/ha-leader', (req, res) => {
  const { getDistributedLeaderService } = require('../services/DistributedLeaderService');
  const leaderService = getDistributedLeaderService();
  return res.status(200).json({ leader: leaderService.getStatus() });
});

module.exports = router;
