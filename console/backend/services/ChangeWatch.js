'use strict';

/**
 * Tells nodes at once that something changed for them.
 *
 * A node learns of a new policy, a revoked key or a removed peer from its heartbeat, every fifteen seconds.
 * Between beats it holds POST /v4/control/changes open with the netmap version it has seen; the answer comes as
 * soon as the version differs, or after HOLD_MS with the same one. The answer carries nothing but the version: the
 * node then beats, and everything it applies still comes through the heartbeat and the netmap.
 *
 * However many nodes wait, one query every STEP_MS reads the version, and none runs while nobody waits. A change is
 * told to at most PER_STEP nodes at each step, longest wait first, and to fewer while netmaps wait to be built,
 * because each of them then asks for one. A node
 * has one wait at a time: a new one ends the one before.
 */

const logger = require('../utils/logger');
const NetmapService = require('./NetmapService');

// Overridable for the tests.
const HOLD_MS = Number(process.env.SOVEREIGN_CHANGES_HOLD_MS) || 20_000;
const STEP_MS = 250;
const PER_STEP = 40;

const waiting = new Map(); // node id -> { seen, deadline, finish }
let running = false;
let stopped = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function watch() {
  if (running) return;
  running = true;
  try {
    while (waiting.size > 0) {
      let version = null;
      try {
        version = await NetmapService.getVersion();
      } catch (err) {
        // The nodes keep waiting, and their heartbeats go on meanwhile.
        logger.warn(`[CHANGES] Could not read the netmap version: ${err.message}`);
      }
      const now = Date.now();
      const room = PER_STEP - NetmapService.buildsWaiting();
      let told = 0;
      for (const wait of [...waiting.values()]) {
        if (version !== null && version !== wait.seen) {
          if (told++ < room) wait.finish(version);
        } else if (now >= wait.deadline) wait.finish(wait.seen);
      }
      if (waiting.size > 0) await sleep(STEP_MS);
    }
  } finally {
    running = false;
  }
}

/**
 * Resolves to the current netmap version once it differs from `seen`, or to `seen` when the hold ends. Resolves to
 * null when there is nothing to say: the node went away, asked again elsewhere, or the server is stopping. `onHangUp`
 * is given a function to call when the node goes away.
 */
function next(nodeId, seen, onHangUp = () => {}) {
  if (stopped) return Promise.resolve(null);
  return new Promise((resolve) => {
    waiting.get(nodeId)?.finish(null);
    const wait = {
      seen,
      deadline: Date.now() + HOLD_MS,
      finish(version) {
        if (waiting.get(nodeId) === wait) waiting.delete(nodeId);
        resolve(version);
      }
    };
    waiting.set(nodeId, wait);
    onHangUp(() => wait.finish(null));
    watch();
  });
}

/** Ends every wait and refuses new ones. A held request would otherwise keep the server from closing. */
function stop() {
  stopped = true;
  for (const wait of [...waiting.values()]) wait.finish(null);
}

module.exports = { next, stop, PER_STEP, HOLD_MS, STEP_MS, waitingCount: () => waiting.size };
