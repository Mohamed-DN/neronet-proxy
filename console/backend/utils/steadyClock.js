const { performance } = require('node:perf_hooks');

// More than a clock is ever slewed between two looks, less than what anybody waits for.
const JUMP_MS = 30_000;

let since = 0; // the start of the process
let offset = Date.now() - performance.now();

/**
 * For how long this server has run without a jump of its clock, in milliseconds. A machine without a battery starts with an
 * old time and gets the right one minutes later: measured by the clock, everything would then have been silent for hours,
 * and every wait would be over at once.
 */
function steadyMs({ wall = Date.now(), monotonic = performance.now() } = {}) {
  const now = wall - monotonic;
  if (Math.abs(now - offset) > JUMP_MS) since = monotonic;
  offset = now;
  return monotonic - since;
}

module.exports = { steadyMs };
