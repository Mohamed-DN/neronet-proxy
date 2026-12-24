/**
 * The part of ACME (RFC 8555) that a certificate for the names of a network takes: one account, one name, one proof by DNS.
 * The key of the certificate is not here and never was: the request comes from the door (DoorRequest.js).
 */
const crypto = require('crypto');
const { readAnswer } = require('../utils/readAnswer');

const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 256 * 1024;

class AcmeError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const b64 = (value) => Buffer.from(value).toString('base64url');

function checkUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AcmeError('authority_answer', 'the authority named no address');
  }
  if (url.protocol !== 'https:') throw new AcmeError('authority_answer', 'the authority must be asked over https');
  return url.href;
}

/** Asks and reads no more than a certificate can be. A redirect would lead to an address nobody checked. */
async function ask(url, options = {}) {
  let res;
  try {
    res = await fetch(checkUrl(url), { ...options, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { res, text: await readAnswer(res, MAX_ANSWER) };
  } catch (err) {
    if (err instanceof AcmeError) throw err;
    throw new AcmeError('authority_silent', `the authority cannot be reached: ${err.cause?.code || err.message}`);
  }
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Acme {
  /** `key` is the private key of the account as PEM. `url` is the account, once there is one. */
  constructor({ directory, key, url = null }) {
    this.directory = directory;
    this.key = crypto.createPrivateKey(key);
    const { crv, kty, x, y } = crypto.createPublicKey(this.key).export({ format: 'jwk' });
    // In this order: its hash is part of every proof (RFC 7638).
    this.jwk = { crv, kty, x, y };
    this.url = url;
    this.nonce = null;
  }

  /** An address the authority named. Only its own host is asked, so that no answer can send this server somewhere else. */
  its(value) {
    const url = checkUrl(value);
    if (new URL(url).host !== new URL(this.directory).host) {
      throw new AcmeError('authority_answer', 'the authority named an address that is not its own');
    }
    return url;
  }

  static newKey() {
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return privateKey.export({ type: 'pkcs8', format: 'pem' });
  }

  async links() {
    if (!this.known) {
      const { res, text } = await ask(this.directory);
      const said = parse(text);
      if (!res.ok || !said.newNonce || !said.newAccount || !said.newOrder) {
        throw new AcmeError('authority_answer', `the authority answered ${res.status} to the first question`);
      }
      this.known = said;
    }
    return this.known;
  }

  /** A signed question. Without a payload it only reads. A nonce that ran out is asked for again. */
  async post(url, payload, { again = 3 } = {}) {
    const to = this.its(url);
    if (!this.nonce) {
      const { res } = await ask(this.its((await this.links()).newNonce), { method: 'HEAD' });
      this.nonce = res.headers.get('replay-nonce');
    }
    const who = this.url ? { kid: this.url } : { jwk: this.jwk };
    const head = b64(JSON.stringify({ alg: 'ES256', nonce: this.nonce, url, ...who }));
    const body = payload === undefined ? '' : b64(JSON.stringify(payload));
    const signature = crypto.sign('sha256', Buffer.from(`${head}.${body}`), {
      key: this.key,
      dsaEncoding: 'ieee-p1363'
    });
    this.nonce = null;
    const { res, text } = await ask(to, {
      method: 'POST',
      headers: { 'Content-Type': 'application/jose+json' },
      body: JSON.stringify({ protected: head, payload: body, signature: b64(signature) })
    });
    this.nonce = res.headers.get('replay-nonce');
    if (res.ok) return { location: res.headers.get('location'), text, said: parse(text) };
    const said = parse(text);
    const kind = String(said.type || '').replace('urn:ietf:params:acme:error:', '');
    if (kind === 'badNonce' && again > 0) return this.post(url, payload, { again: again - 1 });
    throw Object.assign(refusal(kind, res.status, said), { later: secondsOf(res.headers.get('retry-after')) });
  }

  /** Makes the account, or finds the one this key has. The person agreed to the terms before. */
  async register() {
    const { location } = await this.post((await this.links()).newAccount, { termsOfServiceAgreed: true });
    if (!location) throw new AcmeError('authority_answer', 'the authority gave the account no address');
    this.url = this.its(location);
    return this.url;
  }

  /** The name CAA records know the authority by. */
  async identity() {
    const [first] = (await this.links()).meta?.caaIdentities || [];
    return typeof first === 'string' && /^[a-z0-9.-]{1,253}$/.test(first) ? first : new URL(this.directory).hostname;
  }

  async read(url, done, { tries = 30, every = 2000 } = {}) {
    for (let i = 0; i < tries; i++) {
      const { said } = await this.post(url);
      if (said.status === 'invalid') throw invalid(said);
      if (done(said)) return said;
      await wait(every);
    }
    throw new AcmeError('authority_slow', 'the authority did not finish in time');
  }

  /**
   * Orders a certificate for one name. `prove` publishes the text of the proof and answers with what takes it away again.
   * `confirm` is called just before the certificate is made, which can be minutes later, and throws if nobody wants it now.
   * Answers with the chain as PEM.
   */
  async order(name, request, { prove, confirm, pace }) {
    const { location, said: order } = await this.post((await this.links()).newOrder, {
      identifiers: [{ type: 'dns', value: name }]
    });
    if (!location || !order.finalize || order.authorizations?.length !== 1) {
      throw new AcmeError('authority_answer', 'the authority answered an order with something else');
    }
    const [authorization] = order.authorizations;
    const { said: asked } = await this.post(authorization);
    if (asked.status !== 'valid') {
      const challenge = asked.challenges?.find((c) => c.type === 'dns-01');
      if (!challenge?.token) throw new AcmeError('authority_answer', 'the authority takes no proof by DNS');
      const thumb = crypto.createHash('sha256').update(JSON.stringify(this.jwk)).digest('base64url');
      const text = crypto.createHash('sha256').update(`${challenge.token}.${thumb}`).digest('base64url');
      const undo = await prove(text);
      try {
        await this.post(challenge.url, {});
        await this.read(authorization, (a) => a.status === 'valid', pace);
      } finally {
        await undo();
      }
    }
    await this.read(location, (o) => o.status === 'ready', pace);
    await confirm();
    await this.post(order.finalize, { csr: b64(request) });
    const done = await this.read(location, (o) => o.status === 'valid' && o.certificate, pace);
    return (await this.post(done.certificate)).text;
  }
}

/** Retry-After (RFC 9110): seconds, or a date. Zero if there is none. */
function secondsOf(value) {
  const seconds = /^\d{1,9}$/.test(value || '') ? Number(value) : (Date.parse(value || '') - Date.now()) / 1000;
  return seconds > 0 ? Math.ceil(seconds) : 0;
}

/** Why an authority said no, in codes the console has words for. The whole answer goes to the log and to the administrator. */
function refusal(kind, status, said) {
  const first = said.subproblems?.[0] || said;
  const detail = String(first.detail || said.detail || '').slice(0, 500);
  const code =
    {
      rateLimited: 'authority_later',
      caa: 'authority_caa',
      dns: 'proof_unseen',
      unauthorized: 'proof_unseen',
      accountDoesNotExist: 'authority_account',
      rejectedIdentifier: 'authority_name',
      userActionRequired: 'authority_terms'
    }[kind] || (status >= 500 ? 'authority_silent' : 'authority_refused');
  return new AcmeError(code, `the authority answered ${status} ${kind}: ${detail}`, detail);
}

function invalid(said) {
  const error = said.error || said.challenges?.find((c) => c.error)?.error || {};
  return refusal(String(error.type || '').replace('urn:ietf:params:acme:error:', ''), error.status || 400, error);
}

module.exports = { Acme, AcmeError, secondsOf };
