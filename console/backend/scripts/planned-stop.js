#!/usr/bin/env node
// Says that this server is about to stop on purpose, so that the device that watches it from elsewhere (ADR 0085) does not
// ring anybody for the next 30 minutes. cmd/neronet-server runs it before an update. Before stopping the server by hand:
// node scripts/planned-stop.js
const { closeDatabase } = require('../db/index');
const ServerWatch = require('../services/ServerWatch');

async function main() {
  const heard = await ServerWatch.stopOnPurpose();
  if (heard === null) console.log('No device watches this server now.');
  else if (heard) console.log('The device that watches this server knows. It is quiet for 30 minutes.');
  else throw new Error('the device that watches this server did not ask yet: it may ring the administrators');
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(`Not told: ${err.message}`);
      process.exitCode = 1;
    })
    .finally(() => closeDatabase());
}
