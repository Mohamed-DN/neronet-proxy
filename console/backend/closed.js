// A new version on a copy of the data, before anybody may use it (ADR 0078): it brings the database to its version and
// refuses everything else, without reading what is asked. It opens by being started again, once its checks have passed.
const http = require('node:http');
const config = require('./config/env');
const logger = require('./utils/logger');
const { isRestoring } = require('./services/Closed');
const { getPgPool, closeDatabase } = require('./db/index');
const { runMigrations } = require('./db/migrator');

const BODY = JSON.stringify({ error: 'The server is being updated. Try again in a few minutes.', code: 'updating' });

function answer(req, res) {
  // The engine asks from inside the container whether this version is up.
  const own = req.url === '/api/health' && /^(::ffff:)?127\.|^::1$/.test(req.socket.remoteAddress || '');
  res.writeHead(own ? 200 : 503, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Retry-After': '30',
    Connection: 'close'
  });
  res.end(BODY);
}

async function start() {
  // It answers before the migrations: with a long history they take longer than the engine waits for an answer, and the
  // guide asks for their end by itself.
  // Nothing listens for upgrades: a request for a WebSocket is answered like any other.
  const server = http.createServer(answer);
  const stop = () => {
    server.close(() => closeDatabase().then(() => process.exit(0)));
    server.closeAllConnections();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (isRestoring()) {
    server.listen(config.PORT, config.HOST, () =>
      logger.error('Closed: a restore was not finished. Stop this server, repeat the restore, then start it again.')
    );
    return;
  }
  server.listen(config.PORT, config.HOST, () => logger.info('Closed until this version has been checked.'));
  try {
    config.assertProductionSecrets();
    await runMigrations(getPgPool());
  } catch (err) {
    logger.error('The data could not be brought to this version:', err);
    process.exit(1);
  }
  // An update that somebody watches is not a server that was off (ServerStops). Only the copy is told.
  const alive = () =>
    getPgPool()
      .query('UPDATE server_alive SET seen_at = clock_timestamp()')
      .catch(() => {});
  await alive();
  setInterval(alive, 60_000).unref();
}

module.exports = { answer, start };
