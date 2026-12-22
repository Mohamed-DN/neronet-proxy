'use strict';

/**
 * Tells nodes at once that something changed for them.
 *
 * A node learns of a new policy, a revoked key or a removed peer from its heartbeat, every fifteen seconds.
 * Between beats it holds POST /v4/control/changes open with the netmap version it has seen; the answer comes as
 * soon as the version differs, or after HOLD_MS with the same one. The answer carries nothing but the version: the
 * node then beats, and everything it applies still comes through the heartbeat and the netmap.
 *
 * However many nodes wait, one query every STEP_MS reads the version, and none runs while nobody waits. A node has
 * one wait at a time: a new one ends the one before.
 */

const logger = require('../utils/logger');
const NetmapService = require('./NetmapService');

// Overridable for the tests.
const HOLD_MS = Number(process.env.SOVEREIGN_CHANGES_HOLD_MS) || 20_000;
const STEP_MS = 250;

const waiting = new Map(); // node id -> { seen, deadline, finish }
let running = false;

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
      for (const wait of [...waiting.values()]) {
        if (version !== null && version !== wait.seen) wait.finish(version);
        else if (now >= wait.deadline) wait.finish(wait.seen);
      }
      if (waiting.size > 0) await sleep(STEP_MS);
    }
  } finally {
    running = false;
  }
}

/**
 * Resolves to the current netmap version once it differs from `seen`, or to `seen` when the hold ends. `onHangUp`
 * is given a function to call when the node goes away.
 */
function next(nodeId, seen, onHangUp = () => {}) {
  return new Promise((resolve) => {
    waiting.get(nodeId)?.finish(seen);
    const wait = {
      seen,
      deadline: Date.now() + HOLD_MS,
      finish(version) {
        if (waiting.get(nodeId) === wait) waiting.delete(nodeId);
        resolve(version);
      }
    };
    waiting.set(nodeId, wait);
    onHangUp(() => wait.finish(seen));
    watch();
  });
}

module.exports = { next, HOLD_MS, STEP_MS, waitingCount: () => waiting.size };
