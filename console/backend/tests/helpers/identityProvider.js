/**
 * An identity provider on this machine that behaves as the shared sign-in was measured to: ES256, one-time refresh
 * tokens that end their whole session when one is used twice, groups that mix UUIDs and names, and claims that stay the
 * same over renewals. It checks the client, the return address, PKCE and single-use codes.
 */
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const CLIENT_ID = 'neronet';
const CLIENT_SECRET = 'test-client-secret-not-a-real-one';
const PATH = '/oauth2/openid/neronet';

const token = () => crypto.randomBytes(24).toString('base64url');

function newKey(kid = token().slice(0, 12)) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } };
}

async function startIdentityProvider() {
  let origin;
  let key = newKey();
  const published = [key.jwk];
  const codes = new Map();
  const sessions = new Map(); // refresh token -> session
  const provider = {
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    people: new Map(), // sub -> { groups, email, blocked }
    renewals: 0,
    /** The questions who is still in, and what the answer says instead. */
    asked: [],
    tamperStill: null,
    revoked: [],
    down: false,
    slowMs: 0,
    /** Changes the answer to a renewal: { claims, key, algorithm, header, omit }. */
    tamperRenewal: null,
    discovery: {}
  };

  const group = (name) => `${name}@${new URL(origin).hostname}`;

  function idToken(session, wanted) {
    const tamper = wanted || {};
    const person = provider.people.get(session.sub);
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: provider.issuer,
      sub: session.sub,
      aud: CLIENT_ID,
      iat: now,
      nbf: now,
      exp: now + 900,
      auth_time: session.authTime,
      nonce: session.nonce,
      azp: CLIENT_ID,
      jti: session.id,
      name: person.name || 'Somebody',
      email: person.email,
      groups: person.groups.flatMap((name) => [crypto.randomUUID(), name.includes('@') ? name : group(name)]),
      ...tamper.claims
    };
    for (const name of tamper.omit || []) delete claims[name];
    const algorithm = tamper.algorithm || 'ES256';
    return jwt.sign(claims, algorithm === 'none' ? '' : tamper.key || key.privateKey, {
      algorithm,
      ...(algorithm === 'none' ? {} : { keyid: tamper.kid || key.kid })
    });
  }

  function issue(session, tamper) {
    session.current = token();
    sessions.set(session.current, session);
    return {
      access_token: token(),
      token_type: 'Bearer',
      expires_in: 900,
      refresh_token: session.current,
      ...(tamper?.noIdToken ? {} : { id_token: idToken(session, tamper) })
    };
  }

  function redeem(form) {
    if (form.get('grant_type') === 'authorization_code') {
      const entry = codes.get(form.get('code'));
      codes.delete(form.get('code'));
      const verifier = form.get('code_verifier') || '';
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (!entry || entry.redirectUri !== form.get('redirect_uri') || entry.challenge !== challenge) return null;
      return issue(entry.session, entry.tamper);
    }
    if (form.get('grant_type') !== 'refresh_token') return null;
    provider.renewals += 1;
    const session = sessions.get(form.get('refresh_token'));
    if (!session || session.ended) return null;
    if (session.current !== form.get('refresh_token')) {
      session.ended = true; // somebody else holds a copy
      return null;
    }
    if (provider.people.get(session.sub).blocked) return null;
    return issue(session, provider.tamperRenewal);
  }

  const server = http.createServer(async (req, res) => {
    const answer = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (provider.slowMs) await new Promise((resolve) => setTimeout(resolve, provider.slowMs));
    if (provider.down) return answer(503, { error: 'temporarily_unavailable' });
    const { pathname } = new URL(req.url, origin);
    if (pathname === `${PATH}/.well-known/openid-configuration`) {
      return answer(200, {
        issuer: provider.issuer,
        authorization_endpoint: `${origin}/ui/oauth2`,
        token_endpoint: `${origin}/oauth2/token`,
        revocation_endpoint: `${origin}/oauth2/token/revoke`,
        jwks_uri: `${origin}${PATH}/public_key.jwk`,
        ...provider.discovery
      });
    }
    if (pathname === `${PATH}/public_key.jwk`) return answer(200, { keys: published });
    const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
    if (basic !== `${CLIENT_ID}:${provider.clientSecret}`) return answer(401, { error: 'invalid_client' });
    if (pathname === `${PATH}/still`) {
      const { groups, subs } = JSON.parse(raw);
      provider.asked.push({ groups, subs });
      const fine = subs.filter((sub) => provider.people.has(sub) && !provider.people.get(sub).blocked);
      const inside = (name) => fine.filter((sub) => provider.people.get(sub).groups.some((g) => group(g) === name));
      return answer(200, {
        at: Math.floor(Date.now() / 1000),
        active: fine,
        in: Object.fromEntries(groups.map((name) => [name, inside(name)])),
        ...provider.tamperStill
      });
    }
    const form = new URLSearchParams(raw);
    if (pathname === '/oauth2/token') {
      const tokens = redeem(form);
      return tokens ? answer(200, tokens) : answer(400, { error: 'invalid_grant' });
    }
    if (pathname === '/oauth2/token/revoke') {
      provider.revoked.push(form.get('token'));
      const session = sessions.get(form.get('token'));
      if (session) session.ended = true;
      return answer(200, {});
    }
    return answer(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  provider.issuer = `${origin}${PATH}`;
  provider.origin = origin;

  /** What happens at the provider when this person signs in at authUrl: the browser comes back with this. */
  provider.authorize = (authUrl, sub, { tamper, authTime } = {}) => {
    const params = new URL(authUrl).searchParams;
    assert.strictEqual(params.get('client_id'), CLIENT_ID);
    assert.strictEqual(params.get('code_challenge_method'), 'S256');
    const code = token();
    codes.set(code, {
      redirectUri: params.get('redirect_uri'),
      challenge: params.get('code_challenge'),
      tamper,
      session: {
        id: crypto.randomUUID(),
        sub,
        nonce: params.get('nonce'),
        authTime: authTime ?? Math.floor(Date.now() / 1000)
      }
    });
    return { code, state: params.get('state') };
  };
  /** From now on tokens are signed with another key, published beside or instead of the old one. */
  provider.changeKey = () => {
    key = newKey();
    published.splice(0, published.length, key.jwk);
    return key;
  };
  provider.group = group;
  provider.newKey = newKey;
  provider.close = () => new Promise((resolve) => server.close(resolve));
  return provider;
}

module.exports = { startIdentityProvider };
