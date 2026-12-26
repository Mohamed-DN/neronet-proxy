/**
 * Alerts outside the console (ADR 0056): an administrator's own browsers, and what they are told in. Whoever was one may
 * still see theirs and remove them.
 */
const express = require('express');
const router = express.Router();
const AlertService = require('../services/AlertService');
const WebPush = require('../services/WebPush');
const { authenticateToken } = require('../middleware/auth');
const { resolveUserOrg } = require('../middleware/rbac');
const logger = require('../utils/logger');
const { logAuditEvent } = require('../utils/audit');

router.use(authenticateToken);
router.use(resolveUserOrg);
const isTold = (req) =>
  ['super-admin', 'admin'].includes(req.user.role) || ['owner', 'admin'].includes(req.user.org_role);
const requireTold = (req, res, next) =>
  isTold(req) ? next() : res.status(403).json({ error: 'Forbidden: only administrators are told' });

const orgOf = (req) => req.user.organization_id || 'org-default';
const audit = (req, eventType, targetId, message) =>
  logAuditEvent({
    eventType,
    organizationId: orgOf(req),
    severity: 'info',
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetId,
    targetType: 'browser',
    message,
    ipAddress: req.ip
  });

router.get('/', async (req, res, next) => {
  try {
    const told = isTold(req);
    const heard = told && (await AlertService.anybodyHears(orgOf(req)));
    res.json({
      ...(await AlertService.overview(req.user.id)),
      may_turn_on: told,
      ...(heard && { anybody_hears: heard.anybody, phone_hears: heard.phone })
    });
  } catch (err) {
    next(err);
  }
});

router.put('/browser', requireTold, async (req, res, next) => {
  try {
    const { subscription, label, language } = req.body || {};
    const parsed = WebPush.parseSubscription(subscription);
    if (!parsed) {
      return res
        .status(400)
        .json({ error: 'not a subscription of a known push service', code: 'unknown_push_service' });
    }
    if (typeof label !== 'string' || !/^[\p{L}\p{N} .()-]{1,64}$/u.test(label)) {
      return res
        .status(400)
        .json({ error: 'label must be 1 to 64 letters, digits or spaces', code: 'invalid_request' });
    }
    if (!AlertService.LANGUAGES.includes(language)) {
      return res.status(400).json({ error: `language must be one of ${AlertService.LANGUAGES.join(', ')}` });
    }
    // A platform administrator can work in an organisation they are no member of. They would never be told anything.
    if (!(await AlertService.mayHear(req.user.id, orgOf(req)))) {
      return res.status(403).json({ error: 'only a member of the organisation is told', code: 'not_a_member' });
    }
    const added = await AlertService.addBrowser(req.user.id, orgOf(req), parsed, { label, language });
    if (!added) return res.status(409).json({ error: 'too many browsers', code: 'too_many_browsers' });
    const { id } = added;
    await audit(req, 'ALERTS_TURNED_ON', id, `${req.user.username} turned on alerts in ${label}`);
    res.json({ id });
    if (added.untold) {
      AlertService.catchUp(id, added.since).catch((err) =>
        logger.warn(`[ALERTS] ${id} was not told what is open: ${err.message}`)
      );
    }
  } catch (err) {
    next(err);
  }
});

router.delete('/browser/:id', async (req, res, next) => {
  try {
    if (!(await AlertService.removeBrowser(req.user.id, req.params.id))) {
      return res.status(404).json({ error: 'no such browser' });
    }
    await audit(req, 'ALERTS_TURNED_OFF', req.params.id, `${req.user.username} turned off alerts in a browser`);
    res.json({ removed: req.params.id });
  } catch (err) {
    next(err);
  }
});

router.post('/browser/:id/trial', requireTold, async (req, res, next) => {
  try {
    const outcome = await AlertService.trial(req.user.id, req.params.id);
    if (!outcome) return res.status(404).json({ error: 'no such browser' });
    res.json({ outcome });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
