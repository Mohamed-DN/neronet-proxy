/** Privacy (ADR 0052): what the server keeps, for everybody who can sign in, and its settings for who runs it. */
const express = require('express');
const router = express.Router();
const PrivacyService = require('../services/PrivacyService');
const { seesAll } = require('../services/AuditReader');
const { authenticateToken, requireRole } = require('../middleware/auth');

router.use(authenticateToken);

const runsServer = (req) => req.user.role === 'super-admin';

router.get('/', async (req, res, next) => {
  try {
    res.json(await PrivacyService.overview({ serverWide: runsServer(req), seesAll: seesAll(req.user) }));
  } catch (err) {
    next(err);
  }
});

router.put('/', requireRole('super-admin'), async (req, res, next) => {
  try {
    const { history_days: days, record_addresses: addresses, show_past: past } = req.body || {};
    if (days !== null && !PrivacyService.HISTORY_DAYS.includes(days)) {
      return res.status(400).json({
        error: `history_days must be null or one of ${PrivacyService.HISTORY_DAYS.join(', ')}`,
        code: 'invalid_request'
      });
    }
    if (typeof addresses !== 'boolean') {
      return res.status(400).json({ error: 'record_addresses must be true or false', code: 'invalid_request' });
    }
    if (past !== undefined && typeof past !== 'boolean') {
      return res.status(400).json({ error: 'show_past must be true or false', code: 'invalid_request' });
    }
    await PrivacyService.change(
      { history_days: days, record_addresses: addresses, show_past: past },
      { actorId: req.user.id, username: req.user.username, ip: req.ip }
    );
    // The new term holds now, not at the next round.
    const { stopped = null } = await PrivacyService.shortenHistory();
    res.json({ ...(await PrivacyService.overview({ serverWide: true, seesAll: seesAll(req.user) })), stopped });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
