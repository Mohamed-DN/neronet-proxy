/** What survival mode (ADR 0097) refuses for a while. */
const StandIn = require('../services/StandIn');
const { additionsWait: waits } = require('../services/StandInState');

/** The engine asks this one whether the server runs, and would start it again. */
const OWN = '/api/health';

/** Right after a start nobody is answered until it is known who commands. For a device and a relay 503 is silence. */
function whileAsking(req, res, next) {
  if (!StandIn.isAsking() || req.path === OWN) return next();
  res.set({ 'Cache-Control': 'no-store', 'Retry-After': '10' });
  res
    .status(503)
    .json({ error: 'The server has just started and asks who is in command', code: 'asking_who_commands' });
}

/** What lets somebody in or gives somebody more: a device, a person, a right, a way in. What closes is never on it. */
const ADDS = [
  ['POST', /^\/api\/users$/],
  ['POST', /^\/api\/auth\/register$/],
  ['PUT', /^\/api\/users\/[^/]+$/, (body) => body.status === 'active'],
  ['POST', /^\/api\/organizations$/],
  ['POST', /^\/api\/organizations\/[^/]+\/members$/],
  ['PUT', /^\/api\/organizations\/[^/]+\/members\/[^/]+$/, (body) => body.role !== 'member'],
  ['POST', /^\/api\/organizations\/[^/]+\/members\/[^/]+\/(unblock|reset-authenticator)$/],
  ['POST', /^\/api\/organizations\/[^/]+\/invitations$/],
  ['POST', /^\/api\/invitations\/accept$/],
  ['POST', /^\/api\/preauth-keys$/],
  ['POST', /^\/api\/nodes$/],
  ['POST', /^\/api\/nodes\/[^/]+\/(approve|unquarantine)$/],
  ['POST', /^\/api\/nodes\/[^/]+\/action$/, (body) => body.action === 'lift_quarantine'],
  ['POST', /^\/api\/devices\/profile$/],
  ['POST', /^\/api\/passes$/],
  ['POST', /^\/api\/links$/],
  ['POST', /^\/api\/passkeys$/],
  ['POST', /^\/api\/shared-sign-in\/account\/connect\/finish$/],
  ['PUT', /^\/api\/shared-sign-in\/groups\/[^/]+$/, (body) => body.name !== null && body.name !== undefined],
  ['PUT', /^\/api\/bots\/commands$/],
  ['POST', /^\/api\/bots\/[^/]+\/telegram\/sender\/confirm$/],
  ['POST', /^\/api\/connect-keys$/],
  ['POST', /^\/api\/manage-keys$/],
  ['POST', /^\/api\/manage-keys\/plans\/[^/]+\/approve$/],
  ['POST', /^\/api\/app-auth\/device\/approve$/],
  ['POST', /^\/api\/peering\/(request|accept)$/],
  ['POST', /^\/api\/transports\/relays$/],
  ['POST', /^\/api\/stand-in\/(held|closed)\//]
];

/** While a stand-in may command and its list is not read, everything that adds waits. The house goes on otherwise. */
function additionsWait(req, res, next) {
  if (!waits()) return next();
  const path = req.path.replace(/\/+$/, '').toLowerCase();
  const adds = ADDS.some(
    ([method, pattern, when]) => method === req.method && pattern.test(path) && (!when || when(req.body ?? {}))
  );
  if (!adds) return next();
  res.status(409).json({
    error: 'What the stand-in closed is not read yet. Until then nobody can be added',
    code: 'stand_in_waits'
  });
}

module.exports = { whileAsking, additionsWait };
