/**
 * Control Plane Identity & Cryptographic Challenge Service.
 *
 * Implements ADR 0017 (Node Identity v2):
 * - Static X25519 Control Plane Identity keypair & fingerprint
 * - Challenge nonce generation with 90s TTL (Valkey / memory store)
 * - Single-use atomic nonce consumption (anti-replay)
 * - Proof of possession verification via Diffie-Hellman + HKDF + HMAC-SHA256
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');
const config = require('../config/env');
const valkeyStore = require('../db/valkey');

const { NAMESPACE } = valkeyStore;

const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

let cachedKeypair = null;
const memoryChallengeStore = new Map();
// Bounds the in-process store, which fills from an unauthenticated endpoint.
const MEMORY_CHALLENGE_LIMIT = 10000;

function rememberInProcess(nonce, expiresAtMs) {
  if (memoryChallengeStore.size >= MEMORY_CHALLENGE_LIMIT) {
    const now = Date.now();
    for (const [key, expiry] of memoryChallengeStore) {
      if (expiry < now) memoryChallengeStore.delete(key);
    }
    if (memoryChallengeStore.size >= MEMORY_CHALLENGE_LIMIT) {
      const err = new Error('too many outstanding challenges');
      err.status = 503;
      throw err;
    }
  }
  memoryChallengeStore.set(nonce, expiresAtMs);
}

// A nonce kept in one process's memory is single-use in that process only: with
// several control plane instances, another could accept it again. In production a
// Valkey failure therefore fails the challenge instead of falling back.
function challengeStoreUnavailable(err) {
  const e = new Error(`challenge store unavailable: ${err.message}`);
  e.status = 503;
  return e;
}

function rawPrivateToKeyObject(rawBuffer) {
  return crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, rawBuffer]),
    format: 'der',
    type: 'pkcs8'
  });
}

function rawPublicToKeyObject(rawBuffer) {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, rawBuffer]),
    format: 'der',
    type: 'spki'
  });
}

function dataDirectory() {
  return process.env.SOVEREIGN_DATA_DIR || path.resolve(__dirname, '../../data');
}

const keyFile = () => path.join(dataDirectory(), 'control_plane_x25519.key');

function keypairFrom(rawPrivate) {
  const privateKeyObject = rawPrivateToKeyObject(rawPrivate);
  const publicKeyObject = crypto.createPublicKey(privateKeyObject);
  const rawPublic = Buffer.from(publicKeyObject.export({ type: 'spki', format: 'der' }).subarray(-32));
  return {
    privateKeyObject,
    publicKeyObject,
    rawPrivate,
    rawPublic,
    privateKeyHex: rawPrivate.toString('hex'),
    publicKeyHex: rawPublic.toString('hex'),
    fingerprint: crypto.createHash('sha256').update(rawPublic).digest('hex')
  };
}

const WAY_OUT =
  'Restore control_plane_x25519.key from the backup of the data volume (backend_data), or set ' +
  'SOVEREIGN_CONTROL_PLANE_KEY to its 64 hexadecimal digits';

let warned = false;

/** The setting wins over the file. Where they differ, one of them was forgotten, and every node will notice. */
function warnOfAnotherKey(setting) {
  if (warned) return;
  let kept;
  try {
    kept = fs.readFileSync(keyFile(), 'utf8').trim();
  } catch {
    return;
  }
  if (!kept || kept.toLowerCase() === setting.toLowerCase()) return;
  warned = true;
  logger.warn(
    `SOVEREIGN_CONTROL_PLANE_KEY is not the key in ${keyFile()}, and is the one in use. Nodes that enrolled with the ` +
      'key in the file will refuse this server: remove the setting if it is an old one'
  );
}

/**
 * The key kept for this server, or null when there is none yet. Every node checks it against the fingerprint it
 * enrolled with: with another key this is another server to all of them. So whatever cannot be read stops the start.
 */
function storedKey() {
  const setting = (
    process.env.SOVEREIGN_CONTROL_PLANE_KEY ||
    process.env.SOVEREIGN_CONTROL_PLANE_PRIVATE_KEY ||
    ''
  ).trim();
  if (setting) {
    if (!/^[0-9a-f]{64}$/i.test(setting)) {
      throw new Error('SOVEREIGN_CONTROL_PLANE_KEY is not a key: it takes 64 hexadecimal digits');
    }
    warnOfAnotherKey(setting);
    return Buffer.from(setting, 'hex');
  }

  const file = keyFile();
  let content;
  try {
    content = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(
      `The control plane key at ${file} cannot be read (${err.code}). Give the file to the user the server runs as, ` +
        `with mode 0600. It was not replaced`,
      { cause: err }
    );
  }
  if (!/^[0-9a-f]{64}$/i.test(content)) {
    throw new Error(
      `The control plane key at ${file} is damaged and was not replaced. ${WAY_OUT}. ` +
        `An empty file on a server where no node ever enrolled can be deleted`
    );
  }
  return Buffer.from(content, 'hex');
}

/** Writes a new key whole or not at all: half a file would stop every later start. */
function keepKey(rawPrivate) {
  const file = keyFile();
  const unfinished = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dataDirectory(), { recursive: true });
    const fd = fs.openSync(unfinished, 'w', 0o600);
    try {
      fs.writeFileSync(fd, rawPrivate.toString('hex'));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(unfinished, file);
  } catch (err) {
    fs.rmSync(unfinished, { force: true });
    throw new Error(`The control plane key could not be saved to ${file} (${err.message}): no node could rely on it`, {
      cause: err
    });
  }
}

/** The static X25519 keypair of the control plane, made on first use. */
function getControlPlaneKeypair() {
  if (cachedKeypair) return cachedKeypair;
  let rawPrivate = storedKey();
  if (!rawPrivate) {
    const { privateKey } = crypto.generateKeyPairSync('x25519');
    rawPrivate = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32));
    keepKey(rawPrivate);
  }
  cachedKeypair = keypairFrom(rawPrivate);
  return cachedKeypair;
}

/** At the start of the server: a missing key is made, unless nodes have already enrolled with the one that is missing. */
async function prepareControlPlaneKey(pool) {
  if (!cachedKeypair && !storedKey()) {
    const { rowCount } = await pool.query('SELECT 1 FROM node_credentials LIMIT 1');
    if (rowCount > 0) {
      throw new Error(
        `The control plane key is missing from ${keyFile()}, and nodes have enrolled with it. Is the data volume ` +
          `mounted? ${WAY_OUT}. If it is lost, set a new one there (openssl rand -hex 32): every node must then enrol again`
      );
    }
  }
  return getControlPlaneKeypair();
}

function getControlPlanePublicKey() {
  return getControlPlaneKeypair().publicKeyHex;
}

function getControlPlaneFingerprint() {
  return getControlPlaneKeypair().fingerprint;
}

/**
 * Generates an ephemeral challenge nonce with 90s TTL.
 */
async function createChallenge() {
  const nonce = crypto.randomBytes(32).toString('hex');
  const expiresAtMs = Date.now() + 90 * 1000;
  const expiresAt = new Date(expiresAtMs).toISOString();

  const valkey = valkeyStore.getValkeyClient();
  const key = `${NAMESPACE ? `${NAMESPACE}:` : ''}challenge:${nonce}`;

  if (valkey) {
    try {
      await valkey.set(key, '1', 'EX', 90);
    } catch (err) {
      if (config.IS_PRODUCTION) throw challengeStoreUnavailable(err);
      logger.warn(`Valkey set challenge failed: ${err.message}`);
      rememberInProcess(nonce, expiresAtMs);
    }
  } else {
    rememberInProcess(nonce, expiresAtMs);
  }

  return {
    nonce,
    cp_public_key: getControlPlanePublicKey(),
    expires_at: expiresAt
  };
}

/**
 * Validates and atomically consumes a challenge nonce (single-use anti-replay).
 */
async function consumeChallenge(nonce) {
  if (!nonce || typeof nonce !== 'string' || !/^[0-9a-f]{64}$/i.test(nonce.trim())) {
    return false;
  }
  const cleanNonce = nonce.trim().toLowerCase();

  const valkey = valkeyStore.getValkeyClient();
  const key = `${NAMESPACE ? `${NAMESPACE}:` : ''}challenge:${cleanNonce}`;

  if (valkey) {
    try {
      const deleted = await valkey.del(key);
      if (deleted === 1) {
        return true;
      }
    } catch (err) {
      logger.warn(`Valkey del challenge failed: ${err.message}`);
      if (config.IS_PRODUCTION) return false;
    }
  }

  if (memoryChallengeStore.has(cleanNonce)) {
    const expiry = memoryChallengeStore.get(cleanNonce);
    memoryChallengeStore.delete(cleanNonce);
    if (Date.now() <= expiry) {
      return true;
    }
  }

  return false;
}

/**
 * Verifies proof of possession for a given node public key and nonce.
 *
 * Formula:
 * proof = HMAC-SHA256(HKDF-SHA256(X25519(cp_priv, node_pub), info="neronet/v4/register"), nonce || node_pub || role)
 *
 * The role is covered so that a proof made for one role cannot be replayed, or
 * rewritten in transit, to enrol the same key as another -- EXIT_BRIDGE puts a node
 * on other nodes' exit path.
 */
function proofMessage(nonceHex, rawNodePub, role) {
  return Buffer.concat([Buffer.from(nonceHex.trim(), 'hex'), rawNodePub, Buffer.from(String(role), 'utf8')]);
}

function verifyProof(nodePublicKeyHex, nonceHex, proofHex, role = 'CLIENT_ORIGIN') {
  if (!nodePublicKeyHex || !nonceHex || !proofHex) {
    return false;
  }
  if (
    !/^[0-9a-f]{64}$/i.test(nodePublicKeyHex.trim()) ||
    !/^[0-9a-f]{64}$/i.test(nonceHex.trim()) ||
    !/^[0-9a-f]{64}$/i.test(proofHex.trim())
  ) {
    return false;
  }

  try {
    const kp = getControlPlaneKeypair();
    const rawNodePub = Buffer.from(nodePublicKeyHex.trim(), 'hex');
    const nodePubObj = rawPublicToKeyObject(rawNodePub);

    const sharedSecret = crypto.diffieHellman({
      privateKey: kp.privateKeyObject,
      publicKey: nodePubObj
    });

    const derivedKey = Buffer.from(
      crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), Buffer.from('neronet/v4/register', 'utf8'), 32)
    );

    const hmac = crypto.createHmac('sha256', derivedKey);
    hmac.update(proofMessage(nonceHex, rawNodePub, role));
    const expectedProof = hmac.digest();
    const actualProof = Buffer.from(proofHex.trim(), 'hex');

    if (expectedProof.length !== actualProof.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedProof, actualProof);
  } catch (err) {
    logger.warn(`Diffie-Hellman proof verification failed: ${err.message}`);
    return false;
  }
}

/**
 * Computes client-side proof (helper for testing and Go client parity).
 */
function computeClientProof(nodePrivateKeyHex, cpPublicKeyHex, nonceHex, role = 'CLIENT_ORIGIN') {
  const rawNodePriv = Buffer.from(nodePrivateKeyHex.trim(), 'hex');
  const rawCpPub = Buffer.from(cpPublicKeyHex.trim(), 'hex');

  const nodePrivObj = rawPrivateToKeyObject(rawNodePriv);
  const cpPubObj = rawPublicToKeyObject(rawCpPub);

  const sharedSecret = crypto.diffieHellman({
    privateKey: nodePrivObj,
    publicKey: cpPubObj
  });

  const nodePubObj = crypto.createPublicKey(nodePrivObj);
  const nodePubDer = nodePubObj.export({ type: 'spki', format: 'der' });
  const rawNodePub = Buffer.from(nodePubDer.subarray(nodePubDer.length - 32));

  const derivedKey = Buffer.from(
    crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), Buffer.from('neronet/v4/register', 'utf8'), 32)
  );

  const hmac = crypto.createHmac('sha256', derivedKey);
  hmac.update(proofMessage(nonceHex, rawNodePub, role));
  return hmac.digest('hex');
}

module.exports = {
  getControlPlaneKeypair,
  prepareControlPlaneKey,
  getControlPlanePublicKey,
  getControlPlaneFingerprint,
  createChallenge,
  consumeChallenge,
  verifyProof,
  computeClientProof
};
