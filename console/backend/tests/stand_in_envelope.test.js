// The language of survival mode (ADR 0097) against the vectors that the parts in Go are checked with.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const Envelope = require('../services/StandInEnvelope');
const { readable } = require('../services/StandInList');
const vectors = require('../../../pkg/standin/testdata/vectors.json');

describe('what is signed and sealed in survival mode', () => {
  it('has the keys of the vectors', () => {
    for (const { seed, public: key } of Object.values(vectors.keys)) assert.strictEqual(Envelope.publicOf(seed), key);
    const { privateKey, publicKey } = Envelope.newPair();
    assert.strictEqual(Envelope.publicOf(privateKey), publicKey);
    assert.ok(Envelope.isKey(publicKey));
  });

  it('shows a key as the other computer does', () => {
    const key = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0')).join('');
    // The vector of TestKeyFingerprint in pkg/control.
    assert.strictEqual(Envelope.printOf(key), '630d-cd29-66c4-3366-9112-5448-bbb2-5b4f');
  });

  it('signs and opens each envelope to the same bytes', () => {
    for (const { name, type, signer, payload, envelope } of vectors.envelopes) {
      const { seed, public: key } = vectors.keys[signer];
      // Go writes < and & in another way. What is signed is what travels, so both count.
      if (!payload.includes('\\u00')) {
        assert.deepStrictEqual(Envelope.sign(type, JSON.parse(payload), seed), envelope, name);
      }
      assert.deepStrictEqual(Envelope.open(type, envelope, key), JSON.parse(payload), name);
    }
  });

  it('refuses what the others refuse', () => {
    assert.ok(vectors.refused.length > 0);
    for (const { why, type, signer, envelope } of vectors.refused) {
      const key = vectors.keys[signer].public;
      if (type === 'grant') assert.throws(() => Envelope.openGrant(envelope, key), why);
      else if (why.startsWith('a list')) assert.ok(readable(Envelope.open(type, envelope, key)).trouble, why);
      else assert.throws(() => Envelope.open(type, envelope, key), why);
    }
  });

  it('refuses another purpose, another key and a changed byte', () => {
    const [mine, other] = [Envelope.newPair(), Envelope.newPair()];
    const envelope = Envelope.sign('list', { number: 1 }, mine.privateKey);
    assert.deepStrictEqual(Envelope.open('list', envelope, mine.publicKey), { number: 1 });
    assert.throws(() => Envelope.open('grant', envelope, mine.publicKey), /signature/);
    assert.throws(() => Envelope.open('list', envelope, other.publicKey), /signature/);
    const payload = Buffer.from('{"number":2}').toString('base64');
    assert.throws(() => Envelope.open('list', { ...envelope, payload }, mine.publicKey), /signature/);
    assert.throws(() => Envelope.open('list', null, mine.publicKey));
    assert.throws(() => Envelope.open('list', envelope, null), /no key/);
    assert.throws(() => Envelope.sign('letter', {}, mine.privateKey), /no envelope/);
  });

  it('seals and opens the parts of the box as the vectors do', () => {
    for (const box of vectors.boxes) {
      const shares = { judge: { [box.part]: box.share_judge }, stand_in: { [box.part]: box.share_standin } };
      const content = JSON.parse(box.plain);
      assert.deepStrictEqual(Envelope.openPart(box.part, box.number, box.sealed, shares), content);
      const sealed = Envelope.sealPart(box.part, box.number, content, shares, Buffer.from(box.nonce_hex, 'hex'));
      assert.strictEqual(sealed, box.sealed);
      const otherPart = box.part === 'network' ? 'people' : 'network';
      const swapped = { judge: { [otherPart]: box.share_judge }, stand_in: { [otherPart]: box.share_standin } };
      assert.throws(() => Envelope.openPart(otherPart, box.number, box.sealed, swapped));
      assert.throws(() => Envelope.openPart(box.part, box.number + 1, box.sealed, shares));
      const half = { ...shares, judge: { [box.part]: '00'.repeat(32) } };
      assert.throws(() => Envelope.openPart(box.part, box.number, box.sealed, half));
    }
  });
});
