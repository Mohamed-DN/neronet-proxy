const http = require('http');
const express = require('express');
const config = require('./config/env');
const logger = require('./utils/logger');
const corsMiddleware = require('./middleware/cors');
const requestLogger = require('./middleware/logger');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const { cookieParser } = require('./utils/cookies');

const { getPgPool, closeDatabase } = require('./db/index');
const { runMigrations } = require('./db/migrator');
const { bootstrapPostgresAdmin } = require('./db/seed');
const { finishAuditWrites } = require('./utils/audit');
const goBridgeRoutes = require('./routes/goBridge');
const ChangeWatch = require('./services/ChangeWatch');
const HeartbeatBuffer = require('./services/HeartbeatBuffer');
const { initValkey, reportValkeyState, closeValkey } = require('./db/valkey');
const { initTopologySync } = require('./services/TopologySync');
const { startCollector } = require('./services/MetricsCollector');
const { getDistributedLeaderService } = require('./services/DistributedLeaderService');
const { initTopologyWebSocket, closeTopologyWebSocket } = require('./ws/topologyServer');

// Import Route Handlers
const metricsRoutes = require('./routes/metrics');
const requestMetrics = require('./middleware/requestMetrics');
const healthRoutes = require('./routes/health');
const authRoutes = require('./routes/auth');
const passkeyRoutes = require('./routes/passkeys');
const browserSessionRoutes = require('./routes/browserSessions');
const usersRoutes = require('./routes/users');
const nodesRoutes = require('./routes/nodes');
const configsRoutes = require('./routes/configs');
const statsRoutes = require('./routes/stats');
const peeringRoutes = require('./routes/peering');
const riskRoutes = require('./routes/risk');
const aclRoutes = require('./routes/acl');
const geofencingRoutes = require('./routes/geofencing');
const cloudPcRoutes = require('./routes/cloudPc');
const canaryRoutes = require('./routes/canary');
const preauthKeysRoutes = require('./routes/preauthKeys');
const organizationsRoutes = require('./routes/organizations');
const invitationRoutes = require('./routes/invitations');
const transportsRoutes = require('./routes/transports');
const devicesRoutes = require('./routes/devices');
const compartmentsRoutes = require('./routes/compartments');
const connectionOrderRoutes = require('./routes/connectionOrder');
const dropRoutes = require('./routes/drop');
const servicesRoutes = require('./routes/services');
const groupsRoutes = require('./routes/groups');
const passesRoutes = require('./routes/passes');
const linksRoutes = require('./routes/links');
const connectRoutes = require('./routes/connect');
const connectKeysRoutes = require('./routes/connectKeys');
const manageRoutes = require('./routes/manage');
const manageKeysRoutes = require('./routes/manageKeys');
const decoysRoutes = require('./routes/decoys');
const spacesRoutes = require('./routes/spaces');
const privacyRoutes = require('./routes/privacy');
const nameFilterRoutes = require('./routes/nameFilter');
const splitDnsRoutes = require('./routes/splitDns');
const alertRoutes = require('./routes/alerts');
const botRoutes = require('./routes/bots');
const serverWatchRoutes = require('./routes/serverWatch');
const sharedSignInRoutes = require('./routes/sharedSignIn');
const standInRoutes = require('./routes/standIn');
const storageRoutes = require('./routes/storage');
const appAuthRoutes = require('./routes/appAuth');
const Closed = require('./services/Closed');
const StandIn = require('./services/StandIn');
const { whileAsking, additionsWait } = require('./middleware/standIn');
const ModuleLoader = require('./services/ModuleLoader');
const securityHeaders = require('./middleware/securityHeaders');
const { requireFeature } = require('./middleware/featureFlag');
const { apiLimiter, mountNodeControlLimits } = require('./middleware/rateLimit');

function createApp() {
  const app = express();

  // Trust exactly one proxy hop: the nginx container in front of this service.
  //
  // Without this every request reports nginx's address as req.ip. Rate limiting by
  // address would then put the whole world in one bucket, so a single attacker
  // locks everybody out, and every audit event records the wrong origin. `true`
  // would be worse than nothing: it makes Express believe whatever X-Forwarded-For
  // a client sends, which lets an attacker forge a fresh identity per request and
  // bypass the limiter entirely.
  app.set('trust proxy', Number(process.env.SOVEREIGN_TRUST_PROXY_HOPS || '1'));

  app.disable('x-powered-by');

  // By this the door knows our own console behind a page, and opens it to nobody with a link (pkg/door, ownConsole).
  app.use(function consoleMark(_req, res, next) {
    res.set('X-Nero-Console', '1');
    next();
  });

  app.use(Closed.onlyOurGateway(require('./closed').answer));
  app.use(whileAsking);

  // Core Middleware
  app.use(securityHeaders);
  // Other programs, with a key of their own (ADR 0084). Before everything that belongs to a browser or to a person: no page
  // of another site may read it, no cookie counts, and a body is read only where a program tells something.
  app.use('/api/connect', connectRoutes);
  // And those that manage the network, with a key that signs (ADR 0108).
  app.use('/api/manage', manageRoutes);
  app.use(corsMiddleware);
  app.use('/api', corsMiddleware.refuseForeignChanges);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser);
  app.use(requestLogger);
  app.use(requestMetrics);
  app.use(additionsWait);

  // Mount API Sub-Routers

  // Go mesh data-plane bridge. See routes/goBridge.js for the wire contract.
  // Enrolment allocates an overlay address from a finite pool, so it is metered
  // separately and more tightly than ordinary API traffic.
  // Enrolment is metered by address; everything a registered node does after that is
  // metered by its credential, with a generous per-address ceiling on top.
  // A proxy or a tunnel in front of a server that is off answers in its place. By this a device knows who did
  // (pkg/control), also where the answer is that it asks too often.
  app.use('/v4/control', function controlMark(_req, res, next) {
    res.set('X-Nero-Control', '1');
    next();
  });
  mountNodeControlLimits(app);
  app.use('/v4/control', goBridgeRoutes);

  // Baseline budget for every API caller. Endpoint-specific limiters (sign-in,
  // registration) are mounted inside their routers and apply on top of this.
  app.use('/api', apiLimiter);

  // Prometheus metrics, with a token of their own (routes/metrics.js)
  app.use('/metrics', apiLimiter, metricsRoutes);
  app.use('/api/metrics', metricsRoutes);

  app.use('/api', healthRoutes);
  app.use('/api/auth/browser', browserSessionRoutes);
  app.use('/api/auth/passkeys', passkeyRoutes.signIn);
  app.use('/api/passkeys', passkeyRoutes.own);
  app.use('/api/auth', authRoutes);
  app.use('/api/shared-sign-in', sharedSignInRoutes);
  app.use('/api/users', usersRoutes);
  app.use('/api/nodes', nodesRoutes);
  app.use('/api/nodes', riskRoutes);
  app.use('/api/configs', configsRoutes);
  app.use('/api/stats', statsRoutes);
  app.use('/api/audit', statsRoutes);
  app.use('/api/peering', peeringRoutes);
  app.use('/api/risk', riskRoutes);
  app.use('/api/acl', aclRoutes);
  app.use('/api/geofencing', geofencingRoutes);
  app.use('/api/cloud-pc', requireFeature('cloud_pc'), cloudPcRoutes);
  app.use('/api/preauth-keys', preauthKeysRoutes);
  // Before the organizations router, which would otherwise see these paths first.
  app.use('/api/organizations/:orgId/invitations', invitationRoutes.adminRouter);
  app.use('/api/invitations', invitationRoutes.publicRouter);
  app.use('/api/organizations', organizationsRoutes);
  app.use('/api/transports', transportsRoutes);
  app.use('/api/devices', devicesRoutes);
  app.use('/api/compartments', compartmentsRoutes);
  app.use('/api/connection-order', connectionOrderRoutes);
  app.use('/api/drop', dropRoutes);
  app.use('/api/services', servicesRoutes);
  app.use('/api/groups', groupsRoutes);
  app.use('/api/passes', passesRoutes);
  app.use('/api/links', linksRoutes);
  app.use('/api/connect-keys', connectKeysRoutes);
  app.use('/api/manage-keys', manageKeysRoutes);
  app.use('/api/spaces', spacesRoutes);
  app.use('/api/decoys', decoysRoutes);
  app.use('/api/privacy', privacyRoutes);
  app.use('/api/name-filter', nameFilterRoutes);
  app.use('/api/split-dns', splitDnsRoutes);
  app.use('/api/alerts', alertRoutes);
  app.use('/api/bots', botRoutes);
  app.use('/api/server-watch', serverWatchRoutes);
  app.use('/api/stand-in', standInRoutes);
  app.use('/api/storage', storageRoutes);
  app.use('/api/app-auth', appAuthRoutes);

  // Load and mount discrete feature modules (WP-107: nuke, onion, deniability)
  ModuleLoader.loadModules(app);

  // The canary router remains accessible at /api/nuke/canary.txt and /.well-known/canary.txt
  app.use('/api/nuke', canaryRoutes);
  app.use('/', canaryRoutes);

  // 404 & Global Error Handling
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

/**
 * All that a start does to the data, and nothing that anybody outside could notice. A new version is tried with it on a
 * copy (scripts/check-update.js, ADR 0078), so whatever works by itself belongs in initDatabase, after it.
 */
async function prepareData() {
  config.assertProductionSecrets();
  const pool = getPgPool();
  await runMigrations(pool);
  await bootstrapPostgresAdmin(pool);

  // A ceiling naming an unknown transport stops the process here rather than at the
  // first netmap. A ceiling different from the one the netmap was last built under
  // moves the version, or nodes holding it would be told "unchanged".
  await require('./services/TransportPolicyService').reconcileCeiling();

  // Organisation secrets stored before they were sealed with the organisation's
  // data key are sealed now, and data keys wrapped with a retiring KEK re-wrapped.
  const { CryptoShreddingService } = require('./services/CryptoShreddingService');
  if (config.SHRED_KEK_PREVIOUS) {
    await CryptoShreddingService.rewrapAllDataKeys();
    // Seals this server's name towards the push services with the new one too.
    await require('./services/AlertService').openIdentity();
    await require('./services/TelegramBot').sealAgain();
  }
  await CryptoShreddingService.sealLegacySecrets();

  await require('./services/ControlPlaneKeyService').prepareControlPlaneKey(pool);

  const { ensureBootstrapKey, retireBootstrapKey } = require('./services/PreAuthKeyService');
  if (!process.env.SOVEREIGN_BOOTSTRAP_PREAUTH_KEY) {
    await retireBootstrapKey();
  } else {
    const adminRes = await pool.query(
      "SELECT id FROM users WHERE role = 'super-admin' ORDER BY (status = 'active') DESC, created_at, id LIMIT 1"
    );
    if (adminRes.rows.length > 0) {
      await ensureBootstrapKey(process.env.SOVEREIGN_BOOTSTRAP_PREAUTH_KEY, adminRes.rows[0].id);
    }
  }
}

/** All that works by itself once the server is open. Loading it starts nothing, but can fail, and better before that. */
const loadWorkers = () => [
  HeartbeatBuffer.startFlusher,
  initTopologySync,
  ...[
    require('./services/TransportPolicyService'),
    // Apps whose account no longer stands lose their nodes even when they ask for nothing (ADR 0040).
    require('./services/AppAuthService'),
    require('./services/ServiceAccess'),
    require('./services/FileSpaces'),
    require('./services/DecoyService'),
    require('./services/PrivacyService'),
    { startSweeper: require('./services/ServerStops').start },
    { startSweeper: require('./services/ServerDisk').start },
    require('./services/ServerWatch'),
    { startSweeper: () => StandIn.startSweeper({ leads: () => getDistributedLeaderService().isLeader }) },
    require('./services/AlertService'),
    require('./services/BotMessages'),
    require('./services/BotReader'),
    require('./services/DoorCertificates'),
    require('./services/NameFilter'),
    require('./services/ProviderGroups'),
    // Devices whose key ran out are held until somebody approves them again (ADR 0045).
    require('./services/DeviceAdmission')
  ].map((service) => () => service.startSweeper())
];

/** From here on this version acts, and an update or a takeover does not go back any more. */
async function act(workers) {
  Closed.opened();
  // Nobody is answered until it is known who commands (ADR 0097), for a minute at most.
  await StandIn.begin();
  for (const work of workers) work();

  // Leader election among control plane instances (ADR 0001). Periodic jobs that
  // must run once per fleet, not once per instance, run only on the leader: the
  // dead man's switch and scheduled destruction checks, and metrics sampling. The
  // service existed but was never started, so every instance ran them.
  await getDistributedLeaderService().start({
    heartbeatIntervalMs: Number(process.env.SOVEREIGN_LEADER_HEARTBEAT_MS || 5000)
  });

  // After migrations: the collector writes to system_metrics, which the
  // migrations create.
  startCollector();
  logger.info('Database and services initialized and ready.');
}

const fatal = (err) => {
  logger.error('Fatal startup error:', err);
  process.exit(1);
};

/**
 * What takes access away when its time is over, or outside its hours, works on trial too: after a cut a trial can last until
 * somebody opens the guide, and the gateway lets devices in meanwhile. The old server would do the same by itself. A device
 * that did not report says nothing here, because nobody answers it.
 */
const endAccess = () =>
  Promise.all([
    require('./services/Passes')
      .endExpired()
      .catch((err) => logger.warn(`Ending passes failed: ${err.message}`))
      .then(() => require('./services/ServiceAccess').endExpired()),
    require('./services/Links').endExpired(),
    require('./services/ServiceAccess').keepHours(),
    require('./services/DeviceAdmission').sweepExpired({ upSince: Date.now() })
  ]).catch((err) => logger.warn(`Ending expired access failed: ${err.message}`));

async function initDatabase() {
  try {
    initValkey();
    // Give the connection a moment, then say plainly whether it came up. Without
    // this the in-memory fallback is indistinguishable from a working cache.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await reportValkeyState();

    await prepareData();
    const workers = loadWorkers();
    // Before the first map is given out: while this server was off nobody looked, and the time of some access is over.
    await endAccess();
    const trial = Closed.trial();
    if (!trial) return await act(workers);
    logger.info('On trial: only the gateway beside this server is answered.');
    const sweeps = setInterval(endAccess, 5000);
    trial
      .then(() => {
        clearInterval(sweeps);
        return act(workers);
      })
      .catch(fatal);
  } catch (err) {
    logger.error('Database initialization error:', err);
    throw err;
  }
}

const app = createApp();
let server = null;
let wss = null;

function start() {
  initDatabase()
    .then(() => {
      server = http.createServer(app);
      const consoles = () => (wss = initTopologyWebSocket(server));
      const trial = Closed.trial();
      if (trial) trial.then(consoles);
      else StandIn.opened().then(consoles);

      server.listen(config.PORT, config.HOST, () => {
        logger.info(`=======================================================`);
        logger.info(`🚀 NeroNet Management Console Control Plane API running`);
        logger.info(`📡 HTTP: http://${config.HOST}:${config.PORT}`);
        logger.info(`🔌 WebSocket: ws://${config.HOST}:${config.PORT}/ws/topology`);
        logger.info(`🔒 Environment: ${config.NODE_ENV}`);
        logger.info(`=======================================================`);
      });
    })
    .catch(fatal);

  const shutdown = async () => {
    // Whatever does not answer: ended by itself, not killed later.
    setTimeout(() => {
      logger.error('Not everything ended in time, stopping all the same.');
      process.exit(1);
    }, 25_000).unref();
    // Hand leadership over at once rather than when the lock's session times out.
    await getDistributedLeaderService()
      .stop()
      .catch(() => {});
    logger.info('Gracefully stopping NeroNet Console Control Plane...');
    if (server) {
      // Nodes hold requests open and ask again on the same connection, which close() would wait for.
      ChangeWatch.stop();
      setTimeout(() => {
        server.closeAllConnections();
        // Open consoles: a socket that became a WebSocket no longer counts as a connection of the server.
        closeTopologyWebSocket();
      }, 5000).unref();
      server.close(async () => {
        // What was done must be in the audit trail before the database goes.
        await finishAuditWrites();
        await closeDatabase();
        closeValkey();
        process.exit(0);
      });
    } else {
      await finishAuditWrites();
      await closeDatabase();
      closeValkey();
      process.exit(0);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { app, createApp, loadWorkers, prepareData, initDatabase, start };
