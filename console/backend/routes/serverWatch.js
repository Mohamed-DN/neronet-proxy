/** The device that tells the platform's administrators when this server does not answer (ADR 0085). */
const express = require('express');
const router = express.Router();
const AlertService = require('../services/AlertService');
const ServerWatch = require('../services/ServerWatch');
const Telegram = require('../services/Telegram');
const TelegramBot = require('../services/TelegramBot');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { resolveUserOrg, requireSuperAdmin } = require('../middleware/rbac');

router.use(authenticateToken, resolveUserOrg, requireSuperAdmin);

const orgOf = (req) => req.user.organization_id || 'org-default';
const route = (handler) => async (req, res, next) => {
  try {
    await handler(req, res);
  } catch (err) {
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
};
/** Also to turn it off: whoever has only a stolen session must not silence it first. */
const ownPasswordFor = (what) =>
  requireOwnPassword({
    field: 'current_password',
    eventType: 'SERVER_WATCH_REJECTED',
    what,
    severity: 'warn',
    freshSignIn: true
  });
const show = async (req, res) => res.json(await ServerWatch.view(orgOf(req), req.user.id));

router.get('/', route(show));

router.put(
  '/',
  (req, res, next) =>
    typeof req.body?.node_id === 'string' && /^[\x21-\x7e]{1,255}$/.test(req.body.node_id)
      ? next()
      : res.status(400).json({ error: 'node_id names the device', code: 'invalid_request' }),
  ownPasswordFor('Device that watches the server not chosen'),
  route(async (req, res) => {
    await ServerWatch.choose(orgOf(req), req.body.node_id, req.user, {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      ipAddress: req.ip
    });
    await show(req, res);
  })
);

router.delete(
  '/',
  ownPasswordFor('Watch over the server not turned off'),
  route(async (req, res) => {
    await ServerWatch.turnOff(orgOf(req), req.user, req.ip);
    await show(req, res);
  })
);

router.post(
  '/trial',
  route(async (req, res) => {
    await ServerWatch.askTrial(orgOf(req), req.user, req.ip);
    await show(req, res);
  })
);

// Its own bot on Telegram (ADR 0087). The device gets the token, so this is asked for apart from choosing it.
router.put(
  '/telegram',
  (req, res, next) =>
    typeof req.body?.token === 'string' && Telegram.TOKEN.test(req.body.token)
      ? next()
      : res.status(400).json({ error: 'this is not a token of a bot', code: 'telegram_token_refused' }),
  ownPasswordFor('Telegram bot of the watch not set'),
  route(async (req, res) => {
    const by = {
      proof: { code: req.body.totp_code, recovery_code: req.body.recovery_code },
      ipAddress: req.ip
    };
    await TelegramBot.set(req.body.token, orgOf(req), req.user, by, TelegramBot.WATCH);
    await show(req, res);
  })
);

router.delete(
  '/telegram',
  ownPasswordFor('Telegram bot of the watch not removed'),
  route(async (req, res) => {
    await TelegramBot.remove(orgOf(req), req.user, req.ip, TelegramBot.WATCH);
    await show(req, res);
  })
);

router.post(
  '/telegram/link',
  route(async (req, res) => {
    const { language, time_zone: timeZone } = req.body || {};
    if (!AlertService.LANGUAGES.includes(language) || !Telegram.isTimeZone(timeZone)) {
      return res.status(400).json({ error: 'language or time_zone is not known', code: 'invalid_request' });
    }
    if (!(await AlertService.mayHear(req.user.id, orgOf(req)))) {
      return res.status(403).json({ error: 'only a member of the organisation is told', code: 'not_a_member' });
    }
    res.json(await TelegramBot.startLink(req.user.id, orgOf(req), { language, timeZone }, TelegramBot.WATCH));
  })
);

router.get(
  '/telegram/link',
  route(async (req, res) => res.json(await TelegramBot.link(req.user.id, TelegramBot.WATCH)))
);

router.delete(
  '/telegram/link',
  route(async (req, res) => {
    await TelegramBot.dropLink(req.user.id, TelegramBot.WATCH);
    res.json({ state: 'none' });
  })
);

router.post(
  '/telegram/link/confirm',
  route(async (req, res) => {
    await ServerWatch.linkChat(req.user, req.ip);
    await show(req, res);
  })
);

router.delete(
  '/telegram/chat',
  route(async (req, res) => {
    await ServerWatch.dropChat(req.user, req.ip);
    await show(req, res);
  })
);

module.exports = router;
