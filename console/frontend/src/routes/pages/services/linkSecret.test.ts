import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { linkTo, makeLinkSecret } from './linkSecret';

describe('the secret of a link', () => {
  it('is hashed as 32 bytes, in small hexadecimal digits, and written as base64url without padding', async () => {
    // The bytes 0 to 31. Their SHA-256 comes from another program (sha256sum).
    const fixed = {
      subtle: webcrypto.subtle,
      getRandomValues: (into: Uint8Array) => into.map((_, i, all) => (all[i] = i))
    } as unknown as Crypto;
    const { secret, sha256 } = await makeLinkSecret(fixed);
    expect(sha256).toBe('630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd');
    expect(secret).toBe('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8');
    expect(linkTo('photos.example.org', secret)).toBe(`https://photos.example.org/.neronet/link#${secret}`);
  });

  it('is another one each time', async () => {
    const [one, two] = [await makeLinkSecret(webcrypto), await makeLinkSecret(webcrypto)];
    expect(one.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(one.secret).not.toBe(two.secret);
  });

  it('is not made where the browser cannot hash', async () => {
    const { getRandomValues } = webcrypto;
    await expect(makeLinkSecret({ getRandomValues } as unknown as Crypto)).rejects.toThrow(/https/);
  });
});
