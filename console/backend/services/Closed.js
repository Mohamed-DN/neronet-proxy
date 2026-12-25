/**
 * The file that keeps a new version closed (ADR 0078). The guide writes it into the copy of the data before this version
 * starts for the first time, and writes "checked" into it when the old server can no longer start. As long as the file is
 * there this version has not acted yet, and the guide may still go back to the old one.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config/env');

const FILE = path.join(config.DATA_DIR, 'closed');

/** Whether this start may answer people and devices. Whatever cannot be read or is not known means no. */
function mayOpen() {
  try {
    return fs.readFileSync(FILE, 'utf8').trim() === 'checked';
  } catch (err) {
    return err.code === 'ENOENT';
  }
}

/** Whether this version still waits for its checks. */
function isClosed() {
  try {
    return fs.readFileSync(FILE, 'utf8').trim() === 'closed';
  } catch {
    return false;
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

module.exports = { FILE, isClosed, mayOpen, opened };
