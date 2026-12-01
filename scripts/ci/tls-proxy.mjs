// A TLS front for the console backend in the end-to-end runs on a CI runner, standing where nginx stands in the
// real stack: the backend speaks plain http on loopback, and everything that talks to it as a node, an app or a
// relay speaks https to this, with a certificate signed by the run's own CA.
//
//   node tls-proxy.mjs CERT KEY LISTEN_PORT BACKEND_PORT
//
// It forwards requests and answers, nothing else, and listens on loopback only. It exists because a relay refuses an
// admission URL that is not https, and an app given a CA refuses a console address that is not https.
import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';

const [cert, key, listen, backend] = process.argv.slice(2);
if (!cert || !key || !listen || !backend) {
  console.error('usage: tls-proxy.mjs CERT KEY LISTEN_PORT BACKEND_PORT');
  process.exit(2);
}

createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
  const headers = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress ?? '127.0.0.1' };
  const upstream = request({ host: '127.0.0.1', port: Number(backend), method: req.method, path: req.url, headers }, (answer) => {
    res.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}).listen(Number(listen), '127.0.0.1', () => console.log(`tls-proxy on 127.0.0.1:${listen} -> 127.0.0.1:${backend}`));
