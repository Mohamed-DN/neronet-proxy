/**
 * Bots for other programs (ADR 0102). Who runs the platform makes, names and removes them; who runs the organisation links their own
 * chat. What a program sends comes in at routes/connect.js. Below /:id the paths are those of /api/alerts.
 */
const express = require('express');
const router = express.Router();
const AlertService = require('../services/AlertService');
const Bots = require('../services/Bots');
const Telegram = require('../services/Telegram');
const TelegramBot = require('../services/TelegramBot');
const { authenticateToken } = require('../middleware/auth');
const { alertTrialLimiter } = require('../middleware/rateLimit');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireAdministrator, requireSuperAdmin } = require('../middleware/rbac');
const { parseDeviceName } = require('../utils/deviceName');
const { looksLikeOurs } = require('../utils/productNames');

router.use(authenticateToken, resolveUserOrg, requireAdministrator);

const orgOf = (req) => req.user.organization_id || 'org-default';
const proofOf = (req) => ({ code: req.body.totp_code, recovery_code: req.body.recovery_code });
const route = (handler) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) {
      return res.status(err.status).json({ error: err.message, code: err.code, ...(err.bots && { bots: err.bots }) });
    }
    next(err);
  }
};
const ownPasswordFor = (what) =>
  requireOwnPassword({
    field: 'current_password',
    eventType: 'TELEGRAM_BOT_REJECTED',
    what,
    severity: 'warn',
    freshSignIn: true
  });
/** What a bot is called: as a device, and like none of our products. */
const named = (req, res, next) => {
  const name = parseDeviceName(req.body?.name);
  if (!name || looksLikeOurs(name)) {
    return res.status(400).json({
      error: 'name must be 1 to 64 visible characters, and not the name of one of our products',
      code: 'invalid_name'
    });
  }
  req.botName = name;
  next();
};
const withToken = (req, res, next) =>
  typeof req.body?.token === 'string' && Telegram.TOKEN.test(req.body.token)
    ? next()
    : res.status(400).json({ error: 'this is not a token of a bot', code: 'telegram_token_refused' });

router.get(
  '/',
  route(async (req, res) => res.json(await Bots.overview(orgOf(req), req.user)))
);

// Programs that write through the bot of the server.
router.post(
  '/through-home',
  requireSuperAdmin,
  named,
  route(async (req, res) =>
    res.status(201).json(await Bots.createThroughHome(orgOf(req), req.botName, req.user, req.ip))
  )
);

router.post(
  '/',
  requireSuperAdmin,
  named,
  withToken,
  ownPasswordFor('Telegram bot for programs not added'),
  route(async (req, res) => {
    const wanted = { name: req.botName, token: req.body.token };
    const bot = await Bots.create(orgOf(req), wanted, req.user, { proof: proofOf(req), ipAddress: req.ip });
    res.status(201).json(bot);
  })
);

// Made in Telegram from the bot of the server (ADR 0100).
router.post(
  '/make',
  requireSuperAdmin,
  named,
  ownPasswordFor('Telegram bot for programs not made'),
  route(async (req, res) => {
    const of = TelegramBot.oneMore(orgOf(req));
    res.json(await TelegramBot.startMaking(req.botName, req.user, { proof: proofOf(req) }, of));
  })
);

router.get(
  '/make',
  requireSuperAdmin,
  route(async (req, res) => res.json(await TelegramBot.making(req.user.id, TelegramBot.oneMore(orgOf(req)))))
);

router.delete(
  '/make',
  requireSuperAdmin,
  route(async (req, res) => {
    await TelegramBot.dropMaking(req.user.id, TelegramBot.oneMore(orgOf(req)));
    res.json({ state: 'none' });
  })
);

router.post(
  '/make/confirm',
  requireSuperAdmin,
  route(async (req, res) => res.json(await Bots.takeMade(orgOf(req), req.user, req.ip)))
);

router.put(
  '/:id/telegram',
  requireSuperAdmin,
  withToken,
  ownPasswordFor('Telegram bot for programs not set'),
  route(async (req, res) => {
    const of = await Bots.placeOf(orgOf(req), req.params.id);
    const by = { proof: proofOf(req), replace: req.body.replace === true, ipAddress: req.ip };
    await TelegramBot.set(req.body.token, orgOf(req), req.user, by, of);
    res.json(await Bots.one(orgOf(req), req.user.id, of.id));
  })
);

router.delete(
  '/:id/telegram',
  requireSuperAdmin,
  ownPasswordFor('Telegram bot for programs not removed'),
  route(async (req, res) => {
    const by = { proof: proofOf(req), ipAddress: req.ip };
    res.json({ removed: req.params.id, ended_keys: await Bots.remove(orgOf(req), req.params.id, req.user, by) });
  })
);

router.put(
  '/:id/telegram/name',
  requireSuperAdmin,
  named,
  route(async (req, res) => {
    const { links } = req.body;
    if (links !== undefined && typeof links !== 'boolean') {
      return res.status(400).json({ error: 'links is true or false', code: 'invalid_request' });
    }
    res.json(await Bots.change(orgOf(req), req.params.id, { name: req.botName, links }, req.user, req.ip));
  })
);

router.post(
  '/:id/telegram/link',
  route(async (req, res) => {
    const { language, time_zone: timeZone } = req.body || {};
    if (!AlertService.LANGUAGES.includes(language) || !Telegram.isTimeZone(timeZone)) {
      return res.status(400).json({ error: 'language or time_zone is not known', code: 'invalid_request' });
    }
    res.json(await Bots.startLink(orgOf(req), req.params.id, req.user.id, { language, timeZone }));
  })
);

router.get(
  '/:id/telegram/link',
  route(async (req, res) => {
    res.json(await TelegramBot.link(req.user.id, await Bots.placeOf(orgOf(req), req.params.id)));
  })
);

router.delete(
  '/:id/telegram/link',
  route(async (req, res) => {
    await TelegramBot.dropLink(req.user.id, await Bots.placeOf(orgOf(req), req.params.id));
    res.json({ state: 'none' });
  })
);

router.post(
  '/:id/telegram/link/confirm',
  route(async (req, res) => {
    res.json({ outcome: await Bots.linkChat(orgOf(req), req.params.id, req.user, req.ip) });
  })
);

// For programs that write through the bot of the server: into the chat that the caller linked with it.
router.put(
  '/:id/telegram/chat',
  route(async (req, res) => {
    res.json({ outcome: await Bots.join(orgOf(req), req.params.id, req.user, req.ip) });
  })
);

router.delete(
  '/:id/telegram/chat',
  route(async (req, res) => {
    await Bots.dropChat(orgOf(req), req.params.id, req.user, req.ip);
    res.json(await Bots.one(orgOf(req), req.user.id, req.params.id));
  })
);

router.post(
  '/:id/telegram/try',
  alertTrialLimiter,
  route(async (req, res) => res.json({ outcome: await Bots.tryIt(orgOf(req), req.params.id, req.user.id) }))
);

module.exports = router;
