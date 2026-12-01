// A resolver for the exit e2e on a runner (windows-app, macos-app): the exit node is told to use it as its upstream
// (SOVEREIGN_EXIT_DNS), so a name only it knows proves that a lookup went through the exit and not to the network's
// own resolver. It answers inet-echo.test with an address of the TEST-NET-2 range and everything else with
// NXDOMAIN, and appends every name it is asked to the log file, one per line.
//
//   node fake-dns.mjs 127.0.0.1 5399 /path/to/queries.log   (not 5353: that is the port of mDNS, which both systems keep open)
import dgram from 'node:dgram';
import { appendFileSync } from 'node:fs';

const [host, port, log] = process.argv.slice(2);
const KNOWN = { 'inet-echo.test': [198, 51, 100, 80] };

function name(msg) {
  const labels = [];
  let i = 12;
  while (i < msg.length && msg[i] !== 0) {
    labels.push(msg.subarray(i + 1, i + 1 + msg[i]).toString('ascii'));
    i += msg[i] + 1;
  }
  return { n: labels.join('.').toLowerCase(), end: i + 1 + 4 };
}

const s = dgram.createSocket('udp4');
s.on('message', (msg, rinfo) => {
  if (msg.length < 17) return;
  const { n, end } = name(msg);
  appendFileSync(log, `${n}\n`);
  const q = msg.subarray(12, end);
  const ans = KNOWN[n];
  const type = q.readUInt16BE(q.length - 4);
  const hdr = Buffer.alloc(12);
  msg.copy(hdr, 0, 0, 2);
  const found = ans && type === 1;
  hdr.writeUInt16BE(0x8180 | (ans ? 0 : 3), 2);
  hdr.writeUInt16BE(1, 4);
  hdr.writeUInt16BE(found ? 1 : 0, 6);
  const parts = [hdr, q];
  if (found) {
    const a = Buffer.alloc(16);
    a.writeUInt16BE(0xc00c, 0);
    a.writeUInt16BE(1, 2);
    a.writeUInt16BE(1, 4);
    a.writeUInt32BE(30, 6);
    a.writeUInt16BE(4, 10);
    Buffer.from(ans).copy(a, 12);
    parts.push(a);
  }
  s.send(Buffer.concat(parts), rinfo.port, rinfo.address);
});
s.on("error", (e) => {
  console.error(`fake dns: ${e.message}`);
  process.exit(1);
});
s.bind(Number(port), host, () => console.log(`fake dns on ${host}:${port}`));
