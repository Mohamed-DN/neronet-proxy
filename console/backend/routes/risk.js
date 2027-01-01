const express = require('express');
const router = express.Router();
const RiskEngine = require('../services/RiskEngine');
const AuditReader = require('../services/AuditReader');
const { authenticateToken } = require('../middleware/auth');
const { getPgPool } = require('../db/index');
const { resolveMetricsScope, nodeVisibility } = require('../services/FleetVisibility');
const { readPostureCounts } = require('../services/MetricsCollector');
const { sightOf } = require('../services/HiddenGroups');

router.use(authenticateToken);

// Names, owners and scores belong to whoever may see the device: the same devices as GET /api/nodes, in every list and
// every count. The organisation and the role come from the account's record, not from the token.
async function viewOf(req) {
  return {
    tier: sightOf(req.user),
    scope: await resolveMetricsScope(req.user, req.query.org_id)
  };
}

// 2. List All Node Risk Scores
router.get('/scores', async (req, res, next) => {
  try {
    const { tier, scope } = await viewOf(req);
    const risk_scores = await RiskEngine.getAllRiskScores(tier, scope);
    return res.status(200).json({ risk_scores });
  } catch (err) {
    next(err);
  }
});

// 3. Behavioral Risk Dashboard Summary
router.get('/dashboard', async (req, res, next) => {
  try {
    const { tier, scope } = await viewOf(req);
    const dashboard = await RiskEngine.getRiskDashboard(tier, scope);
    return res.status(200).json(dashboard);
  } catch (err) {
    next(err);
  }
});

// 3b. Summary, events and leaderboard.
//
// The console called /risk/summary, /risk/events and /risk/leaderboard; none of the
// three existed. Each 404 fell through to a client-side fixture, so the risk page
// showed a distribution of 14 low / 2 medium / 2 high and an average of 21.4 on any
// fleet, including an empty one. They are served here from the same engine that
// backs /dashboard.
router.get('/summary', async (req, res, next) => {
  try {
    const { tier, scope } = await viewOf(req);
    const d = await RiskEngine.getRiskDashboard(tier, scope);
    const anomalies = (await recentRiskEvents(500, tier, scope)).length;

    // Risk and posture are separate facts. A low risk score says nothing was seen
    // going wrong; it is not evidence that the host is hardened, and the dashboard
    // labelled its low-risk count "Fully compliant posture" on that basis.
    const posture = await readPostureCounts(tier, scope.organizationId, scope.userId);

    return res.status(200).json({
      distribution: {
        low: d.low_risk_nodes,
        medium: d.medium_risk_nodes,
        high: d.high_risk_nodes
      },
      posture,
      average_risk_score: d.average_risk_score,
      total_nodes: d.total_nodes,
      quarantined_nodes: d.quarantined_nodes,
      active_anomalies_count: anomalies
    });
  } catch (err) {
    next(err);
  }
});

router.get('/events', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const { tier, scope } = await viewOf(req);
    const events = await recentRiskEvents(limit, tier, scope);
    return res.status(200).json({ events });
  } catch (err) {
    next(err);
  }
});

// Highest scores first. A node at zero is not on a leaderboard of risk, so the
// list is filtered rather than padded to a fixed length.
router.get('/leaderboard', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 10, 100);
    const { tier, scope } = await viewOf(req);
    const d = await RiskEngine.getRiskDashboard(tier, scope);

    const ranked = d.nodes
      .filter((n) => Number(n.risk_score) > 0)
      .sort((a, b) => Number(b.risk_score) - Number(a.risk_score))
      .slice(0, limit);

    return res.status(200).json({ leaderboard: ranked });
  } catch (err) {
    next(err);
  }
});

/**
 * Security events recorded in the last 24 hours that bear on node risk.
 *
 * Read from the audit ledger, which is where these are actually written; there is
 * no separate risk event table, and inventing one to hold a copy would give two
 * records of the same fact that could disagree.
 */
// Exactly the types the code emits. A type listed here that nothing writes makes
// the filter look thorough while matching nothing.
const RISK_EVENT_TYPES = [
  'NODE_QUARANTINED',
  'NODE_QUARANTINE',
  'NODE_LIFT_QUARANTINE',
  'IMPOSSIBLE_TRAVEL_DETECTED',
  'POSTURE_VIOLATION',
  'GEO_DRIFT_DETECTED',
  'NODE_ATTESTED',
  'RISK_ATTESTATION'
];

async function recentRiskEvents(limit, tier, scope) {
  const visible = nodeVisibility(tier, scope, 2);
  // A risk event names its node as target. Whoever sees every node also reads those of nodes that are gone.
  const everything = visible.where === 'TRUE';
  const { rows } = await getPgPool().query(
    `SELECT id, event_type, actor_username, target_id, severity, message, created_at
       FROM audit_events
      WHERE event_type = ANY($1)
        AND created_at > now() - interval '24 hours'
        ${everything ? '' : `AND target_id IN (SELECT n.id FROM nodes n ${visible.join} WHERE ${visible.where})`}
      ORDER BY created_at DESC
      LIMIT $2`,
    [RISK_EVENT_TYPES, limit, ...visible.params]
  );

  return rows.map((r) => ({
    // It only tells the rows apart. The entry's own is a running number.
    id: AuditReader.handleOf(r.id),
    event_type: r.event_type,
    node_id: r.target_id,
    actor: r.actor_username,
    severity: (r.severity || 'info').toUpperCase(),
    details: r.message,
    created_at: r.created_at
  }));
}

// 5. Get Risk Details for Specific Node
async function handleGetNodeRisk(req, res, next) {
  try {
    const { tier, scope } = await viewOf(req);
    const visible = nodeVisibility(tier, scope, 1);
    const found = await getPgPool().query(
      `SELECT n.* FROM nodes n ${visible.join} WHERE n.id = $1 AND ${visible.where}`,
      [req.params.id, ...visible.params]
    );
    const node = found.rows[0];
    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }
    const score = Number(node.risk_score) || 0;
    const color = score < 40 ? 'green' : score <= 75 ? 'yellow' : 'red';
    return res.status(200).json({
      node_id: node.id,
      name: node.name,
      risk_score: score,
      is_quarantined: Boolean(node.is_quarantined),
      quarantine_reason: node.quarantine_reason,
      status: node.is_quarantined ? 'quarantined' : node.is_healthy ? 'active' : 'degraded',
      color
    });
  } catch (err) {
    next(err);
  }
}

router.get('/:id/risk', handleGetNodeRisk);
router.get('/:id', handleGetNodeRisk);

module.exports = router;
