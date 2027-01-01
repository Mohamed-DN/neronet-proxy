#!/usr/bin/env node
// Writes everything the owner signs of an organisation, for `neronet-sign members -devices <file>` and its page (ADR 0047):
// every device, those in hidden groups too, and the list that is there. No session is given these (ADR 0098): whoever gets
// the file can read the names. The signed list is handed in on the console as always.
// Usage: node scripts/device-list.js [--organization <id>] [--out <file>]
// Without --out it goes to the standard output, and all else to the standard error.
const fs = require('fs');
const { parseArgs } = require('util');
const { getPgPool, closeDatabase } = require('../db/index');
const { EVERYTHING } = require('../services/HiddenGroups');
const SignedDeviceList = require('../services/SignedDeviceList');

const USAGE = 'usage: node scripts/device-list.js [--organization <id>] [--out <file>]';

function optionsFrom(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { organization: { type: 'string' }, out: { type: 'string' } } }));
  } catch (err) {
    throw new Error(`${err.message}\n${USAGE}`, { cause: err });
  }
  for (const [name, value] of Object.entries(values)) if (!value) throw new Error(`--${name} is empty\n${USAGE}`);
  return { organization: 'org-default', ...values };
}

/** Into a new file for this user alone. One that is there stays as it is. */
async function writeNew(path, text) {
  let file;
  try {
    file = await fs.promises.open(path, 'wx', 0o600);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error(`${path} is there already and stays as it is`, { cause: err });
    throw err;
  }
  try {
    await file.writeFile(text);
    await file.sync();
  } catch (err) {
    await fs.promises.unlink(path);
    throw err;
  } finally {
    await file.close();
  }
}

async function run(args, { stdout = process.stdout, say = console.error } = {}) {
  const { organization, out } = optionsFrom(args);
  const { rowCount } = await getPgPool().query('SELECT 1 FROM organizations WHERE id = $1', [organization]);
  if (rowCount === 0) throw new Error(`there is no organisation ${organization}`);
  const list = await SignedDeviceList.exportFor(organization, EVERYTHING);
  const text = `${JSON.stringify(list, null, 2)}\n`;
  if (out) await writeNew(out, text);
  else await new Promise((resolve, reject) => stdout.write(text, (err) => (err ? reject(err) : resolve())));
  say(`${list.devices.length} devices written${out ? ` to ${out}` : ''}.`);
}

if (require.main === module) {
  // The standard output is for the list. Whoever reads it may stop before the end, which the write says too.
  console.log = console.error;
  process.stdout.on('error', () => {});
  run(process.argv.slice(2))
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}

module.exports = { run };
