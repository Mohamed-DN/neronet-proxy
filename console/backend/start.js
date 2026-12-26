// How this server starts. After an update the new version runs on a copy of the data and answers nobody until the guide
// (cmd/neronet-server) has checked it (ADR 0078). While it is closed, server.js is not even loaded: no request can reach
// its handlers, and nothing in it can run in the background.
const { mayOpen } = require('./services/Closed');

require(mayOpen() ? './server' : './closed').start();
