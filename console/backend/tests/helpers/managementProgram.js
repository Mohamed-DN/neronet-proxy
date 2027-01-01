/** A program with a management key (ADR 0108), as tools/nero.ps1 is one: it makes its pair and signs each request. */
const crypto = require('node:crypto');
const request = require('supertest');

function managementProgram(app, { from } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  const fingerprint = crypto.createHash('sha256').update(point).digest('hex');
  const program = { publicKey: point.toString('base64'), fingerprint, server: null };

  /** The parts of a signed request. `change` lets a test sign one thing and send another. */
  program.signed = (
    method,
    path,
    body,
    { at = Date.now() / 1000, lasts = 60, server = program.server, nonce } = {}
  ) => {
    const [only, query = ''] = path.split('?');
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const digest = `sha-256=:${crypto.createHash('sha256').update(text).digest('base64')}:`;
    const created = Math.floor(at);
    const parameters =
      '("@method" "@path" "@query" "neronet-server" "content-digest")' +
      `;created=${created};expires=${created + lasts};nonce="${nonce ?? crypto.randomBytes(16).toString('base64url')}"` +
      `;keyid="${fingerprint}";alg="ecdsa-p256-sha256";tag="neronet-manage-v1"`;
    const base = [
      `"@method": ${method}`,
      `"@path": ${only}`,
      `"@query": ?${query}`,
      `"neronet-server": ${server}`,
      `"content-digest": ${digest}`,
      `"@signature-params": ${parameters}`
    ].join('\n');
    const signature = crypto.sign('sha256', Buffer.from(base), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return {
      method,
      path,
      text,
      headers: {
        'Neronet-Server': server,
        'Content-Digest': digest,
        'Signature-Input': `neronet=${parameters}`,
        Signature: `neronet=:${signature.toString('base64')}:`
      }
    };
  };

  program.send = ({ method, path, text, headers }) => {
    const asked = request(app)[method.toLowerCase()](path).set('X-Forwarded-Proto', 'https').set(headers);
    if (from) asked.set('X-Forwarded-For', from);
    return text ? asked.set('Content-Type', 'application/json').send(text) : asked;
  };

  const at = (path) => `/api/manage/v1/${path}`;
  program.get = (path) => program.send(program.signed('GET', at(path)));
  program.post = (path, body) => program.send(program.signed('POST', at(path), body));
  program.meet = async () => {
    const { body } = await request(app).get(at('server')).set('X-Forwarded-Proto', 'https');
    program.server = body.server;
    return program;
  };
  program.ask = (name = 'nero.ps1') => program.post('asks', { public_key: program.publicKey, program: name });
  return program;
}

module.exports = { managementProgram };
