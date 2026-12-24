const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { parseCookies } = require('../utils/cookies');
const { initTopologyWebSocket, closeTopologyWebSocket } = require('../ws/topologyServer');

describe('What the real-time server does with requests that are not for it', () => {
  let server;

  before(async () => {
    server = http.createServer((req, res) => res.end('ok'));
    initTopologyWebSocket(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });

  after(async () => {
    closeTopologyWebSocket();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const upgrade = async (address) => {
    const socket = net.connect(server.address().port, '127.0.0.1');
    socket.write(
      `GET ${address} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n\r\n`
    );
    return socket;
  };
  const status = async (address) => {
    const socket = await upgrade(address);
    let said = '';
    for await (const part of socket) said += part;
    return Number(said.split(' ')[1]);
  };

  it('answers and closes', { timeout: 10000 }, async () => {
    for (const address of ['/', '/ws', '/ws/topology/more', '//', '/?a=/ws/topology']) {
      assert.equal(await status(address), 404, address);
    }
    assert.equal(await status('/ws/topology'), 401);
  });

  it('goes on when a visitor leaves early', { timeout: 10000 }, async () => {
    for (const address of ['/ws', '/ws/topology']) {
      const accepted = once(server, 'upgrade');
      const socket = await upgrade(address);
      await accepted;
      socket.resetAndDestroy();
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(await response.text(), 'ok');
  });

  it('keeps a cookie of somebody else as it came', () => {
    const cookies = parseCookies({ headers: { cookie: 'theirs=100%; ours=a%20b' } });
    assert.deepEqual({ ...cookies }, { theirs: '100%', ours: 'a b' });
  });
});
