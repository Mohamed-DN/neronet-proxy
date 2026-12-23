const crypto = require('node:crypto');
const express = require('express');
const router = express.Router();
const PrometheusService = require('../services/PrometheusService');
const logger = require('../utils/logger');
const { authenticateToken, requireRole } = require('../middleware/auth');

const digest = (value) => crypto.createHash('sha256').update(value).digest();

/**
 * Counts of devices, people and traffic of the whole platform: for the collector that
 * holds SOVEREIGN_METRICS_TOKEN, and for a platform administrator. Nobody else.
 */
function metricsAccess(req, res, next) {
  const expected = process.env.SOVEREIGN_METRICS_TOKEN;
  const given = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
  if (expected && given && crypto.timingSafeEqual(digest(given), digest(expected))) return next();
  return authenticateToken(req, res, (err) => (err ? next(err) : requireRole('super-admin')(req, res, next)));
}

router.get('/', metricsAccess, async (req, res) => {
  try {
    const output = await PrometheusService.renderMetrics();
    res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    res.status(200).send(output);
  } catch (err) {
    logger.error('Metrics could not be rendered:', err.message);
    res.status(500).setHeader('Content-Type', 'text/plain; charset=utf-8').send('# Error generating metrics\n');
  }
});

module.exports = router;
