/**
 * The file that keeps a new version closed (ADR 0078). The guide writes it into the copy of the data before this version
 * starts for the first time, and writes "checked" into it when the old server can no longer start. As long as the file is
 * there this version has not acted yet, and the guide may still go back to the old one.
 *
 * "restoring" is written by a restore before it destroys anything, and taken away after its last step
 * (docker/backup/neronet-backup.sh). A server that starts meanwhile is closed and leaves the half restored database alone.
 *
 * "trial" is for a takeover (ADR 0076), where the gateway has to be seen working first: only the gateway beside this server
 * gets answers, until the word is "checked". Nobody can change something here that would be lost on the way back.
 */
const dns = require('node:dns/promises');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config/env');

const FILE = path.join(config.DATA_DIR, 'closed');

/** The word in the file, '' without a file, and null for one that cannot be read. */
function word() {
  try {
    return fs.readFileSync(FILE, 'utf8').trim() || null;
  } catch (err) {
    return err.code === 'ENOENT' ? '' : null;
  }
}

/** Whether this start may answer, if only on trial. Whatever cannot be read or is not known means no. */
const mayOpen = () => ['', 'checked', 'trial'].includes(word());

/** Whether this version still waits for its checks. */
const isClosed = () => word() === 'closed';

/** Whether a restore was begun and did not come to its end. */
const isRestoring = () => word() === 'restoring';

let running = null;

/** What resolves at the end of a trial, or null when this server is not on trial. */
function trial() {
  if (!running && word() === 'trial') {
    running = new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!['', 'checked'].includes(word())) return;
        clearInterval(timer);
        running = null;
        resolve();
      }, 500);
    });
  }
  return running;
}

/**
 * Lets only the gateway beside this server through while it is on trial: the address that the web server in front saw, and
 * writes itself, has to be the one its service has in the network of the containers. The name it asked for proves nothing.
 */
function onlyOurGateway(answer) {
  return async function trialGate(req, res, next) {
    if (!running || (req.path.startsWith('/v4/control/') && (await isGateway(req.headers['x-nero-peer']))))
      return next();
    answer(req, res);
  };
}

async function isGateway(peer) {
  if (!peer) return false;
  try {
    return (await dns.lookup('gateway', { all: true })).some(({ address }) => address === peer);
  } catch {
    return false; // it does not run yet
  }
}

/** Takes the file away, for good, before this version does anything that somebody could notice. */
function opened() {
  if (!fs.existsSync(FILE)) return;
  fs.rmSync(FILE);
  // Without this a power cut could bring the file back, and with it the old server.
  const folder = fs.openSync(config.DATA_DIR, 'r');
  try {
    fs.fsyncSync(folder);
  } finally {
    fs.closeSync(folder);
  }
}

module.exports = { FILE, isClosed, isRestoring, mayOpen, onlyOurGateway, opened, trial };
