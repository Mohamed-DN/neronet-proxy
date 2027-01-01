const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword, auditRejection } = require('../middleware/ownPassword');
const { passkeyAddressLimiter, passkeyAddLimiter } = require('../middleware/rateLimit');
const Passkeys = require('../services/Passkeys');
const { logAuditEvent } = require('../utils/audit');
const {
  setAuthCookies,
  setPasskeyCookie,
  takePasskeyCookie,
  setNewPasskeyCookie,
  takeNewPasskeyCookie
} = require('../utils/cookies');
const { setBrowserCookies, browserOperation } = require('../utils/browserCredentials');

// Before a sign-in at /api/auth/passkeys, and one's own at /api/passkeys, where the console renews an ended access token.
const signIn = express.Router();
const own = express.Router();

const actorOf = (req) => ({ id: req.user.id, sessionId: req.sessionAuthority.sessionId });
const told = (req, user, eventType, severity, message) =>
  logAuditEvent({
    eventType,
    organizationId: user.organization_id || 'org-default',
    severity,
    actorUserId: user.id,
    actorUsername: user.username,
    targetId: user.id,
    targetType: 'user',
    message,
    ipAddress: req.ip
  });

/** The question goes into the browser that asked, where no script can read it. */
function giveQuestion(req, res, keep, { options, sealed }) {
  keep(req, res, sealed, Passkeys.QUESTION_MS);
  res.set('Cache-Control', 'no-store');
  return res.status(200).json(options);
}

// --- At the sign-in page, before anybody is known -------------------------------------

signIn.get('/offer', passkeyAddressLimiter, async (req, res, next) => {
  try {
    return res.status(200).json({ offered: await Passkeys.offered(req.query.host) });
  } catch (err) {
    return next(err);
  }
});

signIn.post('/sign-in/start', passkeyAddressLimiter, async (req, res, next) => {
  try {
    return giveQuestion(req, res, setPasskeyCookie, await Passkeys.startSignIn(req.get('Origin')));
  } catch (err) {
    return next(err);
  }
});

signIn.post('/sign-in', passkeyAddressLimiter, async (req, res, next) => {
  // Whatever happens next, this question is not answered a second time.
  const sealed = takePasskeyCookie(req, res);
  try {
    const browser = browserOperation(req);
    const { session, passkey, copied, user } = await Passkeys.signIn({
      sealed,
      response: req.body?.response,
      origin: req.get('Origin'),
      ipAddress: req.ip,
      browser
    });
    if (copied) {
      told(
        req,
        user,
        'AUTH_PASSKEY_COPIED',
        'critical',
        `Sign-in of ${user.username} refused: the passkey "${copied.name}" may have been copied`
      );
      return res
        .status(401)
        .json({ error: 'This passkey may have been copied and was refused', code: 'passkey_copied' });
    }
    if (browser) setBrowserCookies(req, res, session);
    else setAuthCookies(req, res, session);
    told(
      req,
      session.user,
      'AUTH_LOGIN',
      'info',
      `User ${session.user.username} logged in with the passkey "${passkey.name}"`
    );
    res.set('Cache-Control', 'no-store');
    if (browser) return res.status(200).json({ candidate: session.browser, user: session.user });
    return res.status(200).json({ token: session.token, user: session.user });
  } catch (err) {
    return next(err);
  }
});

// --- For whoever is signed in ----------------------------------------------------------

own.get('/', authenticateToken, async (req, res, next) => {
  try {
    return res.status(200).json(await Passkeys.list(req.user.id, req.query.host));
  } catch (err) {
    return next(err);
  }
});

const confirmed = requireOwnPassword({
  field: 'current_password',
  eventType: 'AUTH_PASSKEY_ADD_REJECTED',
  what: 'Passkey not added'
});
own.post('/start', authenticateToken, passkeyAddLimiter, confirmed, async (req, res, next) => {
  try {
    const { totp_code, recovery_code } = req.body;
    const question = await Passkeys.startAdding(actorOf(req), {
      counts: req.confirmationCounts,
      proof: { code: totp_code, recovery_code },
      origin: req.get('Origin')
    });
    return giveQuestion(req, res, setNewPasskeyCookie, question);
  } catch (err) {
    if (err.code === 'second_factor_invalid') {
      await auditRejection(req, 'AUTH_PASSKEY_ADD_REJECTED', 'Passkey not added: the code did not verify');
    }
    return next(err);
  }
});

own.post('/', authenticateToken, async (req, res, next) => {
  const sealed = takeNewPasskeyCookie(req, res);
  try {
    const added = await Passkeys.finishAdding(actorOf(req), {
      sealed,
      response: req.body?.response,
      name: req.body?.name,
      origin: req.get('Origin')
    });
    told(req, req.user, 'AUTH_PASSKEY_ADDED', 'warning', `${req.user.username} added the passkey "${added.name}"`);
    return res.status(201).json(added);
  } catch (err) {
    return next(err);
  }
});

own.delete('/:id', authenticateToken, async (req, res, next) => {
  try {
    const gone = await Passkeys.remove(actorOf(req), req.params.id);
    told(req, req.user, 'AUTH_PASSKEY_REMOVED', 'warning', `${req.user.username} removed the passkey "${gone.name}"`);
    return res.status(204).end();
  } catch (err) {
    return next(err);
  }
});

module.exports = { signIn, own };
