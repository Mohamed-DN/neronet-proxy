const crypto = require('node:crypto');

/** The little of CBOR that a new key needs: whole numbers, bytes, text and maps. */
function cbor(value) {
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  };
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flat().map(cbor)]);
  return Buffer.concat([head(2, value.length), value]);
}

const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

/** A phone with one passkey, that signs what it is told. `said` changes what the browser claims, `flags` what the device does. */
class PasskeyDevice {
  constructor({ origin }) {
    this.origin = origin;
    this.id = crypto.randomBytes(32);
    this.pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.uses = 0;
  }

  // Present, checked, may be synced, is synced.
  data({ host, flags = 0x1d, more = Buffer.alloc(0) }) {
    const uses = Buffer.alloc(4);
    uses.writeUInt32BE(this.uses);
    return Buffer.concat([sha256(host), Buffer.from([flags]), uses, more]);
  }

  answer(type, challenge, said) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false, ...said }));
  }

  make(options, { said, flags = 0x1d, format = 'none', statement, ownWord = false } = {}) {
    this.handle = options.user.id;
    const { x, y } = this.pair.publicKey.export({ format: 'jwk' });
    const key = new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(x, 'base64url')],
      [-3, Buffer.from(y, 'base64url')]
    ]);
    const more = Buffer.concat([Buffer.alloc(16), Buffer.from([0, this.id.length]), this.id, cbor(key)]);
    const authData = this.data({ host: options.rp.id, flags: flags | 0x40, more });
    const client = this.answer('webauthn.create', options.challenge, said);
    // Signed with the new key itself: a statement with no maker in it.
    const own = () => new Map([['alg', -7], ['sig', this.signature(authData, client)]]); // prettier-ignore
    const made = new Map([
      ['fmt', ownWord ? 'packed' : format],
      ['attStmt', ownWord ? own() : (statement ?? new Map())],
      ['authData', authData]
    ]);
    const id = this.id.toString('base64url');
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: client.toString('base64url'),
        attestationObject: cbor(made).toString('base64url'),
        transports: ['internal', 'hybrid', 'nonsense']
      }
    };
  }

  signature(authData, client) {
    return crypto.sign('sha256', Buffer.concat([authData, sha256(client)]), this.pair.privateKey);
  }

  sign(options, { said, flags, handle = this.handle } = {}) {
    const authData = this.data({ host: options.rpId, flags });
    const client = this.answer('webauthn.get', options.challenge, said);
    const id = this.id.toString('base64url');
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: client.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: this.signature(authData, client).toString('base64url'),
        userHandle: handle
      }
    };
  }
}

module.exports = { PasskeyDevice };
