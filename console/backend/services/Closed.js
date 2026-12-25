/**
 * The file that keeps a new version closed (ADR 0078). The guide writes it into the copy of the data before this version
 * starts for the first time, and writes "checked" into it when the old server can no longer start.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config/env');

const FILE = path.join(config.DATA_DIR, 'closed');

/** Whether this start may answer people and devices. Whatever cannot be read or is not known means no. */
function mayOpen() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT';
  }
  if (text.trim() !== 'checked') return false;
  fs.rmSync(FILE);
  return true;
}

module.exports = { FILE, mayOpen };
