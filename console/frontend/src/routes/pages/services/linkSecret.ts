import { DropCryptoUnavailable, newFileKey } from '../../../drop/dropCrypto';
import { toBase64Url } from '../../../drop/link';

export interface LinkSecret {
  /** Goes into the link and nowhere else. */
  secret: string;
  /** All that the server is told of it. */
  sha256: string;
}

export async function makeLinkSecret(source: Crypto = globalThis.crypto): Promise<LinkSecret> {
  if (!source?.subtle) throw new DropCryptoUnavailable();
  const raw = newFileKey(source);
  // Of the bytes, not of the text in the link: the door does the same.
  const digest = new Uint8Array(await source.subtle.digest('SHA-256', raw as BufferSource));
  return { secret: toBase64Url(raw), sha256: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') };
}

/** Browsers do not send what stands behind the #. */
export const linkTo = (name: string, secret: string): string => `https://${name}/.neronet/link#${secret}`;
