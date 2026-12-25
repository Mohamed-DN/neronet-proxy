const routes = require('./routes');
const NukeEngine = require('./NukeEngine');
const { steadyMs } = require('../../utils/steadyClock');

// By then the right time has come over the network.
const CLOCK_SETTLES_MS = 3_600_000;

module.exports = {
  register(core) {
    core.logger.info('Registering NeroNuke module routes and scheduler');

    // Mount module routes at /api/nuke
    core.routes.mount('/api/nuke', routes);

    // Schedule dead man's switch and scheduled destruction checks every 60s
    core.scheduler.every(60000, async () => {
      try {
        await NukeEngine.checkExpiredDeadManSwitches({ dates: steadyMs() > CLOCK_SETTLES_MS });
      } catch (err) {
        core.logger.error(`Error in DMS background check: ${err.message}`);
      }
    });
  },

  NukeEngine
};
