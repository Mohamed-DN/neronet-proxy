/**
 * The request for the certificate of a door (ADR 0066). The door says a public key and a signature; everything else in the
 * request is written here, so a door that was taken over can ask for no name but the one its network has.
 */
const crypto = require('crypto');

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), body]);
};
const hex = (s) => Buffer.from(s, 'hex');

const SEQUENCE = 0x30;
const SET = 0x31;
const OCTETS = 0x04;
const BITS = 0x03;
const EXTENSION_REQUEST = hex('06092a864886f70d01090e');
const SUBJECT_ALT_NAME = hex('0603551d11');
const ECDSA_WITH_SHA256 = hex('06082a8648ce3d040302');
/** All of a P-256 key but its 64 bytes: SubjectPublicKeyInfo has no other form for an uncompressed point. */
const P256 = hex('3059301306072a8648ce3d020106082a8648ce3d03010703420004');

/** The part that is signed: version 0, no subject, the key, and one name. */
function signedPart(name, publicKey) {
  const names = der(SEQUENCE, der(0x82, Buffer.from(name, 'ascii')));
  const extensions = der(SEQUENCE, der(SEQUENCE, SUBJECT_ALT_NAME, der(OCTETS, names)));
  return der(
    SEQUENCE,
    hex('020100'),
    der(SEQUENCE),
    publicKey,
    der(0xa0, der(SEQUENCE, EXTENSION_REQUEST, der(SET, extensions)))
  );
}

/** The certification request (PKCS #10) for a name, or null when the key is none or did not sign it. */
function write(name, publicKeyBase64, signatureBase64) {
  if (typeof publicKeyBase64 !== 'string' || typeof signatureBase64 !== 'string') return null;
  const publicKey = Buffer.from(publicKeyBase64, 'base64');
  const signature = Buffer.from(signatureBase64, 'base64');
  if (publicKey.length !== P256.length + 64 || !publicKey.subarray(0, P256.length).equals(P256)) return null;
  const signed = signedPart(name, publicKey);
  try {
    const key = crypto.createPublicKey({ key: publicKey, type: 'spki', format: 'der' });
    if (!crypto.verify('sha256', signed, key, signature)) return null;
  } catch {
    return null; // no point of the curve
  }
  return der(SEQUENCE, signed, der(SEQUENCE, ECDSA_WITH_SHA256), der(BITS, Buffer.from([0]), signature));
}

module.exports = { write, signedPart };
