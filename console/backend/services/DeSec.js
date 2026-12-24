/**
 * deSEC (desec.io), a DNS service run by a non-profit, holds the text record that proves a name to the authority. What is
 * kept of it is a token that can write that one record and nothing else (ADR 0066).
 */
const crypto = require('crypto');
const { readAnswer } = require('../utils/readAnswer');

const TIMEOUT_MS = 20_000;
const MAX_ANSWER = 1024 * 1024;
/** It takes two writes a second for a domain, and fifteen a minute. */
let gap = 1100;
const rest = (times = 1) => new Promise((resolve) => setTimeout(resolve, gap * times));
/** One name directly under it is free for an account. */
const SHARED = 'dedyn.io';
const OURS = /^neronet-[0-9a-f]{20}\.dedyn\.io$/;
/** The record a certificate is proved with, below our domain. */
const PROOF = '_acme-challenge';

class DeSecError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const api = () => (process.env.SOVEREIGN_DESEC_API || 'https://desec.io/api/v1').replace(/\/+$/, '');

async function call(token, method, path, body, again = true) {
  let res;
  let said;
  try {
    res = await fetch(`${api()}${path}`, {
      method,
      headers: { Authorization: `Token ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    said = await readAnswer(res, MAX_ANSWER);
  } catch (err) {
    throw new DeSecError('desec_silent', `deSEC cannot be reached: ${err.cause?.code || err.message}`);
  }
  if (res.status === 429 && again) {
    await rest(3);
    return call(token, method, path, body, false);
  }
  if (res.status === 429 || res.status >= 500) throw new DeSecError('desec_silent', `deSEC answered ${res.status}`);
  let value = null;
  try {
    value = JSON.parse(said);
  } catch {
    // Some answers have no body.
  }
  return { status: res.status, ok: res.ok, value };
}

/** A token is letters, digits, - and _. Anything else would not be one, and must not come into a header. */
const looksLikeToken = (token) => typeof token === 'string' && /^[A-Za-z0-9_-]{16,100}$/.test(token);

/**
 * Makes, with a token that may do everything in the account, our domain and a token for its one record. The strong one is
 * not kept and is invalid afterwards.
 */
async function prepare(strong) {
  const mine = await call(strong, 'GET', '/domains/');
  if (mine.status === 401) throw new DeSecError('desec_token', 'deSEC does not know this token');
  if (!mine.ok || !Array.isArray(mine.value)) throw new DeSecError('desec_token', `deSEC answered ${mine.status}`);
  let domain = mine.value.map((d) => d?.name).find((name) => OURS.test(name));
  if (!domain) {
    if (mine.value.some((d) => String(d?.name).endsWith(`.${SHARED}`))) {
      throw new DeSecError('desec_taken', `the account has a name under ${SHARED} already, and gets only one`);
    }
    domain = `neronet-${crypto.randomBytes(10).toString('hex')}.${SHARED}`;
    const made = await call(strong, 'POST', '/domains/', { name: domain });
    if (made.status === 403) throw new DeSecError('desec_rights', 'the token may not create a domain');
    if (!made.ok) throw new DeSecError('desec_refused', `deSEC made no domain: ${made.status}`);
  }
  const made = await call(strong, 'POST', '/auth/tokens/', { name: `NeroNet, ${PROOF} only` });
  if (made.status === 403) throw new DeSecError('desec_rights', 'the token may not make another one');
  const { id, token } = made.value || {};
  if (!made.ok || !looksLikeToken(token) || !/^[0-9a-f-]{36}$/.test(id)) {
    throw new DeSecError('desec_refused', `deSEC made no token: ${made.status}`);
  }
  try {
    // First that it may write nothing, then the one record. Until then it could write everything.
    for (const rule of [
      { domain: null, subname: null, type: null, perm_write: false },
      { domain, subname: PROOF, type: 'TXT', perm_write: true }
    ]) {
      const { ok, status } = await call(strong, 'POST', `/auth/tokens/${id}/policies/rrsets/`, rule);
      if (!ok) throw new DeSecError('desec_refused', `deSEC did not limit the token: ${status}`);
    }
    await prove(domain, token);
  } catch (err) {
    await call(strong, 'DELETE', `/auth/tokens/${id}/`).catch(() => {});
    throw err;
  }
  return { domain, token };
}

/** What the rules say is one thing; this tries it. */
async function prove(domain, token) {
  const at = (subname) => ({ subname, type: 'TXT', ttl: 3600, records: ['"neronet"'] });
  const other = await call(token, 'PUT', `/domains/${domain}/rrsets/`, [at('neronet-must-not-write')]);
  const tokens = await call(token, 'GET', '/auth/tokens/');
  if (other.status !== 403 || tokens.status !== 403) {
    throw new DeSecError('desec_refused', 'the token of deSEC could do more than write one record');
  }
  await rest();
  await write(domain, token, ['neronet']);
  await rest();
  await write(domain, token, []);
}

/** Ends the strong token. False when it is still good, which the person has to know. */
async function forget(strong) {
  try {
    return (await call(strong, 'POST', '/auth/logout/')).ok;
  } catch {
    return false;
  }
}

/** Writes the texts of the record, in place of those it has. None removes it. */
async function write(domain, token, texts) {
  const { ok, status } = await call(token, 'PUT', `/domains/${domain}/rrsets/`, [
    { subname: PROOF, type: 'TXT', ttl: 3600, records: texts.map((t) => `"${t}"`) }
  ]);
  if (!ok) throw new DeSecError('desec_refused', `deSEC did not take the record: ${status}`);
}

module.exports = {
  DeSecError,
  PROOF,
  looksLikeToken,
  prepare,
  forget,
  write,
  /** For tests: how long to wait between two writes. */
  setGap: (ms) => {
    gap = ms;
  }
};
