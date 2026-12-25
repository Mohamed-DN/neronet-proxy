const fs = require('node:fs');
const path = require('node:path');

/** The names in a directory are on the disk only once the directory is. Not every system can do this. */
function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch {
    // The file is there all the same.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Writes a file for this user alone, whole or not at all, also when the power goes. With `once`, one that is there stays
 * and EEXIST is thrown.
 */
function keepFile(file, content, { once = false } = {}) {
  const unfinished = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fd = fs.openSync(unfinished, 'w', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (once) fs.linkSync(unfinished, file);
    else fs.renameSync(unfinished, file);
  } finally {
    fs.rmSync(unfinished, { force: true });
  }
  syncDirectory(path.dirname(file));
}

module.exports = { keepFile };
