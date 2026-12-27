const { WebSocketServer, WebSocket } = require('ws');
const logger = require('../utils/logger');
const { resolveAccessToken, browserV2Authority, SessionAuthorityError } = require('../services/SessionAuthority');
const { parseCookies } = require('../utils/cookies');
// Lazy: BrowserContextService loads SessionAuthority, which this module also uses.
const isSelected = (...args) => require('../services/BrowserContextService').isSelected(...args);
const { registerWsBroadcaster } = require('../services/TopologySync');

let wss = null;
const clients = new Set();

// Browser-v2 sockets name their context and selected issuance (non-secret) in the
// query; the credential is that issuance's HttpOnly cookie on the upgrade request.
// The same authenticator as HTTP decides, so a late or retired cookie grants nothing.
async function authenticateBrowserSocket(req, parsedUrl) {
  if (parsedUrl.searchParams.get('protocol') !== '2')
    throw new SessionAuthorityError(400, 'Unsupported browser protocol');
  // Browsers always send Origin on a WebSocket upgrade; its absence is not a browser.
  if (!req.headers.origin) throw new SessionAuthorityError(403, 'Browser origin is required');
  const headers = {
    origin: req.headers.origin,
    'x-neronet-browser-protocol': '2',
    'x-neronet-browser-context': parsedUrl.searchParams.get('context') || undefined,
    'x-neronet-browser-issuance': parsedUrl.searchParams.get('issuance') || undefined
  };
  const browserRequest = { headers, cookies: parseCookies(req), get: (name) => headers[name.toLowerCase()] };
  const browser = await browserV2Authority(browserRequest);
  return {
    token: browser.token,
    ...browser.authority,
    browser: { contextId: browser.proof.id, issuanceId: browser.issuance.id }
  };
}

async function authenticateSocket(req) {
  const parsedUrl = new URL(req.url, 'http://localhost');
  if (parsedUrl.searchParams.has('protocol')) return authenticateBrowserSocket(req, parsedUrl);
  let token = parsedUrl.searchParams.get('token');

  if (!token && req.headers['authorization']) {
    const authHeader = req.headers['authorization'];
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.substring(7).trim();
    }
  }

  if (!token && req.headers['sec-websocket-protocol']) {
    token = req.headers['sec-websocket-protocol'].split(',')[0].trim();
  }

  if (!token) throw new SessionAuthorityError(401, 'Authentication required');
  return { token, ...(await resolveAccessToken(token)) };
}

function initTopologyWebSocket(httpServer) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

  httpServer.on('upgrade', async (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    // This server has one stream. Any other address gets an answer, as over plain HTTP.
    if (req.url.split('?')[0] !== '/ws/topology') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n', () => socket.destroy());
      return;
    }

    let authResult;
    try {
      authResult = await authenticateSocket(req);
    } catch (err) {
      const status = err.status || 503;
      const reason = status === 403 ? 'Forbidden' : status === 401 ? 'Unauthorized' : 'Service Unavailable';
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }

    if (socket.destroyed) return;

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.user = authResult.user;
      ws.token = authResult.token;
      ws.expiresAt = authResult.expiresAt;
      ws.browser = authResult.browser || null;
      ws.isAlive = true;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    clients.add(ws);
    logger.info(`WebSocket client connected: ${ws.user.username} (${ws.user.role}) [Total: ${clients.size}]`);

    // Send initial greeting handshake. What the session may see is the server's business and stays here.
    const { sight: _, ...user } = ws.user;
    ws.send(
      JSON.stringify({
        type: 'CONNECTED',
        message: 'Connected to NeroNet Topology Real-Time Stream',
        user,
        channel: 'neronet:topology:events',
        timestamp: new Date().toISOString()
      })
    );

    // An idle stream expires too; it must not depend on receiving a fleet event.
    let expiryTimer = null;
    const scheduleExpiry = () => {
      const remaining = ws.expiresAt - Date.now();
      if (remaining <= 0) {
        ws.close(1008, 'Session expired');
        return;
      }
      // Longer delays overflow Node's signed 32-bit timer and become one millisecond.
      expiryTimer = setTimeout(scheduleExpiry, Math.min(remaining, 2147483647));
      expiryTimer.unref();
    };
    if (ws.expiresAt) scheduleExpiry();

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', async (message) => {
      try {
        const parsed = JSON.parse(message.toString());
        if (parsed.type === 'PING') {
          if (await refreshSocketAuthority(ws)) {
            ws.send(JSON.stringify({ type: 'PONG', timestamp: new Date().toISOString() }));
          }
        }
      } catch (e) {
        // Ignore malformed text frames
      }
    });

    ws.on('close', () => {
      if (expiryTimer) clearTimeout(expiryTimer);
      clients.delete(ws);
      logger.info(`WebSocket client disconnected: ${ws.user.username} [Total: ${clients.size}]`);
    });

    ws.on('error', (err) => {
      logger.warn(`WebSocket client socket error: ${err.message}`);
      clients.delete(ws);
    });
  });

  // Heartbeat ping interval
  const pingInterval = setInterval(async () => {
    if (!wss) return;
    for (const ws of clients) {
      if (ws.isAlive === false) {
        clients.delete(ws);
        ws.terminate();
        continue;
      }
      if (await refreshSocketAuthority(ws)) {
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, 30000);
  pingInterval.unref();

  wss.on('close', () => {
    clearInterval(pingInterval);
  });

  // Register broadcaster with TopologySync
  registerWsBroadcaster(broadcastTopologyMessage);

  logger.info('Topology WebSocket Server mounted at /ws/topology');
  return wss;
}

function closeTopologyWebSocket() {
  if (wss) {
    for (const client of clients) {
      try {
        client.terminate();
      } catch (e) {}
    }
    clients.clear();
    try {
      wss.close();
    } catch (e) {}
    wss = null;
  }
}

// Organisation roles that see the whole organisation's topology, as GET
// /api/stats/topology does. A member sees their own nodes.
const ORG_WIDE_ROLES = new Set(['owner', 'admin', 'network_admin', 'auditor']);

/**
 * Whether a topology event may go to a connected console user.
 *
 * The platform super-admin sees every event. Anyone else sees events of their own
 * organisation only: all of them with an organisation-wide role, their own nodes and
 * account otherwise. The previous rule sent every event that carried no user_id, and
 * every relay and exit node event, to every user: node names, addresses and account
 * wipes of other organisations included.
 */
function isVisibleTo(user, event) {
  if (!user) return false;
  // A hidden device (ADR 0098) is unknown to every sight its group is not open to, to its owner and the platform too.
  // A marked event without a list of places is for nobody.
  if (event.hidden && !(Array.isArray(event.places) && event.places.includes(user.sight))) return false;
  if (user.role === 'super-admin') return true;

  const eventOrg = event.organization_id ?? event.node?.organization_id ?? null;
  const eventUser = event.user_id ?? event.node?.user_id ?? event.payload?.user_id ?? null;
  const own = Boolean(eventUser) && eventUser === user.id;

  if (eventOrg && eventOrg !== (user.organization_id || 'org-default')) return false;
  if (!eventOrg) return own;
  return own || ORG_WIDE_ROLES.has(user.org_role);
}

async function refreshSocketAuthority(client) {
  if (client.readyState !== WebSocket.OPEN) return false;
  try {
    const authority = await resolveAccessToken(client.token);
    // A v2 socket holds one issuance; once its context selects another (refresh,
    // account switch, logout) that issuance grants nothing, socket included.
    if (client.browser && !(await isSelected(client.browser.contextId, client.browser.issuanceId)))
      throw new SessionAuthorityError(401, 'Browser issuance no longer selected');
    if (client.readyState !== WebSocket.OPEN) return false;
    client.user = authority.user;
    return true;
  } catch {
    client.close(1008, 'Session no longer authorized');
    return false;
  }
}

async function broadcastTopologyMessage(payload) {
  if (clients.size === 0) return;

  let dataObj = payload;
  if (typeof payload === 'string') {
    try {
      dataObj = JSON.parse(payload);
    } catch {
      dataObj = null;
    }
  }
  // The channel is shared: whatever is on it that is not an event goes to nobody.
  if (!dataObj || typeof dataObj !== 'object') {
    logger.warn('Ignored a topology message that is not an event');
    return;
  }

  // The mark and the places are for choosing who hears it, and go no further.
  const { hidden, places, ...said } = dataObj;
  const dataString = JSON.stringify(said);

  for (const client of clients) {
    if ((await refreshSocketAuthority(client)) && isVisibleTo(client.user, dataObj)) {
      client.send(dataString);
    }
  }
}

function getConnectedClientsCount() {
  return clients.size;
}

module.exports = {
  initTopologyWebSocket,
  closeTopologyWebSocket,
  broadcastTopologyMessage,
  getConnectedClientsCount,
  isVisibleTo
};
