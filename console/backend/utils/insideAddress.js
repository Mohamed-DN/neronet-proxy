/** Whether a request came from a home or from the network itself, as far as its address tells. One more wall, never the only. */
const net = require('net');

const inside = new net.BlockList();
for (const [address, bits] of [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['100.64.0.0', 10]
]) {
  inside.addSubnet(address, bits, 'ipv4');
}
inside.addSubnet('fc00::', 7, 'ipv6');
inside.addSubnet('fe80::', 10, 'ipv6');
inside.addAddress('::1', 'ipv6');

function isInside(text) {
  const address = String(text)
    .trim()
    .replace(/^::ffff:(?=\d+\.)/i, '');
  const family = net.isIP(address);
  return family !== 0 && inside.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Every address that anybody on the way wrote down has to be inside. A proxy in front adds the one it was asked from, so
 * somebody outside is seen behind it too; what they write themselves can only add one more that has to be inside.
 */
function cameFromInside(req) {
  const told = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .filter((one) => one.trim() !== '');
  const others = ['x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'x-client-ip'].flatMap(
    (name) => req.headers[name] ?? []
  );
  return !req.headers.forwarded && [req.socket.remoteAddress, req.ip, ...told, ...others].every(isInside);
}

module.exports = { cameFromInside, isInside };
