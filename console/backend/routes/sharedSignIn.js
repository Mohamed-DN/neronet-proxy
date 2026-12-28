/**
 * The shared sign-in of the Nero products (services/SharedSignIn.js). A sign-in started here is finished at
 * POST /api/auth/oidc/callback, like one at an organisation's own provider.
 */
const express = require('express');
const { authenticateToken } = require('../middleware/auth');
const { requireOwnPassword } = require('../middleware/ownPassword');
const { oidcStartLimiter, oidcFinishLimiter } = require('../middleware/rateLimit');
const { requireSuperAdmin } = require('../middleware/rbac');
const { STATE_TTL_MS } = require('../services/OidcProtocol');
const SharedSignIn = require('../services/SharedSignIn');
const { setOidcCookie, takeOidcCookie } = require('../utils/cookies');
const { refuseOidc } = require('../utils/oidcAnswers');
const AclPolicyGuard = require('../services/AclPolicyGuard');
const { sightOf } = require('../services/HiddenGroups');

const router = express.Router();

/** Answers with what `work` returns, or with why it did not go. */
const answer = (work) => async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json(await work(req, res));
  } catch (err) {
    return refuseOidc(res, 400, err);
  }
};

/** Sends the browser to the sign-in service. What it has to bring back goes into its cookie only. */
function leave(req, res, { authUrl, pending }) {
  setOidcCookie(req, res, pending, STATE_TTL_MS);
  return { authUrl };
}

/** What may be changed only by somebody who came in with a password of this server: the service has no say in itself. */
async function requireLocalSession(req, res, next) {
  try {
    if (await SharedSignIn.isLocalSession(req.sessionAuthority.sessionId)) return next();
    return res.status(403).json({ error: 'Sign in with your password here for this', code: 'local_sign_in_needed' });
  } catch (err) {
    return next(err);
  }
}

const ownPassword = (what) =>
  requireOwnPassword({ field: 'current_password', eventType: 'SHARED_SIGN_IN_REJECTED', what });

// For the sign-in page.
router.get(
  '/',
  answer(() => SharedSignIn.offer())
);
router.post(
  '/start',
  oidcStartLimiter,
  answer(async (req, res) =>
    leave(req, res, await SharedSignIn.start({ fresh: req.body?.fresh === true, isNew: req.body?.is_new === true }))
  )
);

router.use(authenticateToken);

// Everybody's own account.
const session = (req) => req.sessionAuthority.sessionId;
router.get(
  '/account',
  answer((req) => SharedSignIn.ofAccount(req.user.id, session(req)))
);
router.post(
  '/account/connect',
  requireLocalSession,
  ownPassword('Account not connected'),
  answer(async (req, res) =>
    leave(req, res, await SharedSignIn.startConnecting(req.user, session(req), req.confirmationCounts))
  )
);
router.post(
  '/account/connect/finish',
  oidcFinishLimiter,
  answer((req, res) => {
    const sealedPending = takeOidcCookie(req, res);
    const { code, state } = req.body || {};
    return SharedSignIn.finishConnecting({ code, state, sealedPending }, req.user, session(req), { ipAddress: req.ip });
  })
);
router.post(
  '/account/disconnect',
  ownPassword('Account not disconnected'),
  answer(async (req) => {
    const { ended_sessions: ended } = await SharedSignIn.leave(req.user, session(req), { ipAddress: req.ip });
    return { signed_out: ended.includes(session(req)) };
  })
);

// The connection, for administrators of the platform.
router.use(requireSuperAdmin);
const change = [requireLocalSession, ownPassword('Shared sign-in not changed')];

router.get(
  '/connection',
  answer(() => SharedSignIn.status())
);
router.post(
  '/connection/look',
  requireLocalSession,
  answer((req) => SharedSignIn.look(req.body?.issuer_url))
);
router.put(
  '/connection',
  change,
  answer((req) => SharedSignIn.setUp(req.body, req.user, { ipAddress: req.ip }))
);
router.patch(
  '/connection',
  change,
  answer((req) => SharedSignIn.change(req.body, req.user, { ipAddress: req.ip }))
);
router.post(
  '/connection/keys',
  change,
  answer((req) => SharedSignIn.acceptKeys(req.body.keys, req.user, { ipAddress: req.ip }))
);
router.delete(
  '/connection',
  change,
  answer(async (req) => {
    await SharedSignIn.remove(req.user, { ipAddress: req.ip, leavePeople: req.body.leave_people === true });
    return { configured: false };
  })
);
// Somebody who cannot sign in there any more, and may not use their password while connected.
/** A group that NeroID fills (ADR 0089): what it may open here is decided as the connection itself is. */
router.put('/groups/:id', change, async (req, res, next) => {
  try {
    const name = req.body.name ?? null;
    if (name !== null && typeof name !== 'string') {
      return res.status(400).json({ error: 'name must be a string or null', code: 'invalid_provider_group' });
    }
    return res.json(await SharedSignIn.tieGroup(req.params.id, name, req.user, { ipAddress: req.ip }));
  } catch (err) {
    if (err.failures) {
      const failures = await AclPolicyGuard.seenBy(err.failures, sightOf(req.user)).catch(() => []);
      return res.status(409).json({ error: 'policy_tests_failed', failures });
    }
    if (err.status && err.code) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});
router.post(
  '/people/:userId/disconnect',
  change,
  answer(async (req) => {
    await SharedSignIn.disconnect(req.params.userId, req.user, { ipAddress: req.ip });
    return { disconnected: true };
  })
);

module.exports = router;
