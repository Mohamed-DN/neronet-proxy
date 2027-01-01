/**
 * Alerts outside the console (ADR 0056): an administrator's own browsers, and what they are told in. Whoever was one may
 * still see theirs and remove them.
 */
const express = require('express');
const router = express.Router();
const AlertLog = require('../services/AlertLog');
const AlertService = require('../services/AlertService');
const Telegram = require('../services/Telegram');
const TelegramBot = require('../services/TelegramBot');
const WebPush = require('../services/WebPush');
const { authenticateToken } = require('../middleware/auth');
const { alertTrialLimiter } = require('../middleware/rateLimit');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireSuperAdmin } = require('../middleware/rbac');
const { parseDeviceName } = require('../utils/deviceName');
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
      ...(told && { telegram: await TelegramBot.view() }),
      ...(heard && { anybody_hears: heard.anybody, phone_hears: heard.phone })
    });
  } catch (err) {
    next(err);
  }
});

router.get('/log', requireTold, async (req, res, next) => {
  try {
    const log = await AlertLog.read(req.user.id, orgOf(req));
    if (!log) return res.status(403).json({ error: 'only a member of the organisation is told', code: 'not_a_member' });
    res.set('Cache-Control', 'no-store').json(log);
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

router.post('/browser/:id/trial', requireTold, alertTrialLimiter, async (req, res, next) => {
  try {
    const outcome = await AlertService.trial(req.user.id, req.params.id);
    if (!outcome) return res.status(404).json({ error: 'no such browser' });
    res.json({ outcome });
  } catch (err) {
    next(err);
  }
});

const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) {
      return res.status(err.status).json({ error: err.message, code: err.code, ...(err.bots && { bots: err.bots }) });
    }
    next(err);
  }
};

// Telegram (ADR 0086): the bot is the platform's, a chat is somebody's own. Without the bot nobody is told there, so a stolen
// session can take it away as little as set it.
const ownPasswordFor = (what) =>
  requireOwnPassword({
    field: 'current_password',
    eventType: 'TELEGRAM_BOT_REJECTED',
    what,
    severity: 'warn',
    freshSignIn: true
  });

router.put(
  '/telegram',
  requireSuperAdmin,
  (req, res, next) =>
    typeof req.body?.token === 'string' && Telegram.TOKEN.test(req.body.token)
      ? next()
      : res.status(400).json({ error: 'this is not a token of a bot', code: 'telegram_token_refused' }),
  ownPasswordFor('Telegram bot not set'),
  route(async (req, res) => {
    await TelegramBot.set(req.body.token, orgOf(req), req.user, {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      replace: req.body.replace === true,
      ipAddress: req.ip
    });
    res.json({ telegram: await TelegramBot.view() });
  })
);

router.delete(
  '/telegram',
  requireSuperAdmin,
  ownPasswordFor('Telegram bot not removed'),
  route(async (req, res) => {
    await TelegramBot.remove(orgOf(req), req.user, req.ip);
    res.json({ telegram: null });
  })
);

router.put(
  '/telegram/name',
  requireSuperAdmin,
  route(async (req, res) => {
    const name = parseDeviceName(req.body?.name);
    if (!name) {
      return res.status(400).json({ error: 'name must be 1 to 64 visible characters', code: 'invalid_name' });
    }
    const there = await TelegramBot.rename(name, orgOf(req), req.user, req.ip);
    res.json({ telegram: await TelegramBot.view(), renamed_there: there });
  })
);

router.post(
  '/telegram/link',
  requireTold,
  route(async (req, res) => {
    const { language, time_zone: timeZone } = req.body || {};
    if (!AlertService.LANGUAGES.includes(language) || !Telegram.isTimeZone(timeZone)) {
      return res.status(400).json({ error: 'language or time_zone is not known', code: 'invalid_request' });
    }
    if (!(await AlertService.mayHear(req.user.id, orgOf(req)))) {
      return res.status(403).json({ error: 'only a member of the organisation is told', code: 'not_a_member' });
    }
    res.json(await TelegramBot.startLink(req.user.id, orgOf(req), { language, timeZone }));
  })
);

router.get(
  '/telegram/link',
  requireTold,
  route(async (req, res) => res.json(await TelegramBot.link(req.user.id)))
);

router.delete(
  '/telegram/link',
  requireTold,
  route(async (req, res) => {
    await TelegramBot.dropLink(req.user.id);
    res.json({ state: 'none' });
  })
);

router.post(
  '/telegram/link/confirm',
  requireTold,
  route(async (req, res) => {
    const { organizationId, language, subscription } = await TelegramBot.takeLink(req.user.id);
    if (!(await AlertService.mayHear(req.user.id, organizationId))) {
      return res.status(403).json({ error: 'only a member of the organisation is told', code: 'not_a_member' });
    }
    const added = await AlertService.addBrowser(req.user.id, organizationId, subscription, {
      label: 'Telegram',
      language,
      way: 'telegram'
    });
    if (!added) return res.status(409).json({ error: 'too many browsers', code: 'too_many_browsers' });
    await AlertService.keepOneChat(req.user.id, added.id);
    await audit(req, 'ALERTS_TURNED_ON', added.id, `${req.user.username} turned on alerts on Telegram`);
    const outcome = await AlertService.trial(req.user.id, added.id);
    res.json({ id: added.id, outcome });
    if (added.untold && outcome === 'sent') {
      AlertService.catchUp(added.id, added.since).catch((err) =>
        logger.warn(`[ALERTS] ${added.id} was not told what is open: ${err.message}`)
      );
    }
  })
);

module.exports = router;
