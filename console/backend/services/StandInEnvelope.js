/**
 * What this server, the stand-in and the judge sign and seal for each other (ADR 0097): Ed25519 over the bytes as they
 * travel, and AES-256-GCM under a key of which the judge and the stand-in have one half each.
 */
const crypto = require('node:crypto');

const PREFIX = 'nero-survival-v1';
const BOX = 'nero-box-v1';
const TYPES = ['judge-request', 'grant', 'box', 'node-state', 'list', 'standin-request', 'beat'];
const PARTS = ['network', 'people'];
const KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** What stands before the 32 bytes of an Ed25519 key in PKCS#8 and SPKI. */
const PRIVATE = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC = Buffer.from('302a300506032b6570032100', 'hex');

const privateKey = (hex) =>
  crypto.createPrivateKey({ key: Buffer.concat([PRIVATE, Buffer.from(hex, 'hex')]), format: 'der', type: 'pkcs8' });
const publicKey = (hex) =>
  crypto.createPublicKey({ key: Buffer.concat([PUBLIC, Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' });
const publicOf = (privateHex) =>
  crypto
    .createPublicKey(privateKey(privateHex))
    .export({ format: 'der', type: 'spki' })
    .subarray(PUBLIC.length)
    .toString('hex');

/** A new pair, both halves in hex. */
function newPair() {
  const secret = crypto.randomBytes(32).toString('hex');
  return { privateKey: secret, publicKey: publicOf(secret) };
}

const isKey = (value) => typeof value === 'string' && KEY.test(value);

function signedBytes(type, raw) {
  if (!TYPES.includes(type)) throw new Error(`no envelope is of type ${type}`);
  return Buffer.concat([Buffer.from(`${PREFIX}\n${type}\n`), raw]);
}

function sign(type, payload, privateHex) {
  const raw = Buffer.from(JSON.stringify(payload));
  return {
    payload: raw.toString('base64'),
    signature: crypto.sign(null, signedBytes(type, raw), privateKey(privateHex)).toString('hex')
  };
}

/** What stands in an envelope. Throws for one that is not of this type and by this key, before anything of it is read. */
function open(type, envelope, publicHex) {
  const { payload, signature } = envelope ?? {};
  if (!isKey(publicHex)) throw new Error('there is no key to check it with');
  if (typeof payload !== 'string' || !BASE64.test(payload) || !SIGNATURE.test(signature)) {
    throw new Error(`this is no ${type}`);
  }
  const raw = Buffer.from(payload, 'base64');
  if (!crypto.verify(null, signedBytes(type, raw), publicKey(publicHex), Buffer.from(signature, 'hex'))) {
    throw new Error(`the signature of this ${type} is wrong`);
  }
  const content = JSON.parse(raw.toString('utf8'));
  if (content === null || typeof content !== 'object' || Array.isArray(content)) throw new Error(`this is no ${type}`);
  return content;
}

const LONGEST_GRANT = 3600;

/** A grant that says what a grant can say. `signer` is the judge. */
function openGrant(envelope, signer) {
  const grant = open('grant', envelope, signer);
  const { number, kind, server_key: server, issued_at: from, not_after: until } = grant;
  const time = kind === 'home' ? until === 0 : until > from && until - from <= LONGEST_GRANT;
  const well = [number, from, until].every(Number.isSafeInteger) && number > 0 && from > 0 && isKey(server) && time;
  if (!well || !['home', 'network', 'people'].includes(kind)) throw new Error('this is no grant');
  return grant;
}

const newShares = () => {
  const share = () => crypto.randomBytes(32).toString('hex');
  return { judge: { network: share(), people: share() }, stand_in: { network: share(), people: share() } };
};

function boxKey(part, judgeHalf, standInHalf) {
  if (!PARTS.includes(part)) throw new Error(`no part of the box is called ${part}`);
  if (!isKey(judgeHalf) || !isKey(standInHalf)) throw new Error('half of the key of the box is missing');
  const [a, b] = [judgeHalf, standInHalf].map((half) => Buffer.from(half, 'hex'));
  const whole = Buffer.from(a.map((byte, i) => byte ^ b[i]));
  return Buffer.from(crypto.hkdfSync('sha256', whole, Buffer.alloc(0), `${BOX}|${part}`, 32));
}

function sealPart(part, number, content, shares, nonce = crypto.randomBytes(12)) {
  const cipher = crypto.createCipheriv('aes-256-gcm', boxKey(part, shares.judge[part], shares.stand_in[part]), nonce);
  cipher.setAAD(Buffer.from(`${BOX}|${part}|${number}`));
  const sealed = [cipher.update(JSON.stringify(content), 'utf8'), cipher.final()];
  return Buffer.concat([nonce, ...sealed, cipher.getAuthTag()]).toString('base64');
}

function openPart(part, number, sealed, shares) {
  const bytes = Buffer.from(sealed, 'base64');
  const key = boxKey(part, shares.judge[part], shares.stand_in[part]);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(`${BOX}|${part}|${number}`));
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'));
}

/** What a device shows the stand-in. It opens nothing here. */
const credentialOf = (secretHex, nodeId) =>
  `nso1_${crypto.createHmac('sha256', Buffer.from(secretHex, 'hex')).update(nodeId).digest('hex')}`;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** So that a person can compare two keys: the text that the other computer shows (KeyFingerprint in pkg/control/types.go). */
const printOf = (key) =>
  key &&
  crypto.createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex').slice(0, 32).match(/.{4}/g).join('-');

module.exports = {
  PARTS,
  newPair,
  publicOf,
  isKey,
  sign,
  open,
  openGrant,
  newShares,
  sealPart,
  openPart,
  credentialOf,
  sha256,
  printOf
};
