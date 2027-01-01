/**
 * The way to the program that holds the owner's key, on the computer of whoever looks at this page, and back.
 *
 * neronet-sign shows a page of its own on this port (cmd/neronet-sign/page.go). The list goes there and the signed one comes
 * back in the fragment of an address, which a browser sends to no server. So the program asks the network for nothing, and
 * this page needs no permission to talk to it.
 */
const SIGNER = 'http://127.0.0.1:7643/';
/** Never from this server: whoever took it over could hand out a program of their own. */
export const SIGNER_DOWNLOAD = 'https://github.com/Mohamed-DN/neronet-proxy/releases';
const PENDING = 'neronet-signing';
const RETURNED = 'signed-list=';
/** Firefox takes no longer address. A list of this length goes as a file. */
const LONGEST = 1_000_000;

const toText = (value: string) => {
  let bytes = '';
  for (const byte of new TextEncoder().encode(value)) bytes += String.fromCharCode(byte);
  return btoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromText = (text: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))
  );

/** The address that opens the list in neronet-sign, or null when it is too long for one. */
export function signerAddress(list: unknown): string | null {
  // Only a list that this tab sent for is taken back: a link from elsewhere must not hand one in.
  const pass = crypto.randomUUID();
  const back = new URL(window.location.pathname, window.location.origin);
  back.searchParams.set('signing', pass);
  const address = `${SIGNER}#${toText(JSON.stringify({ back: back.href, list }))}`;
  if (address.length > LONGEST) return null;
  sessionStorage.setItem(PENDING, pass);
  return address;
}

/** The signed list that the address of this page brings, once. */
export function takeSignedList(): string | null {
  const { hash, search, pathname } = window.location;
  if (!hash.startsWith(`#${RETURNED}`)) return null;
  const pass = new URLSearchParams(search).get('signing');
  const expected = sessionStorage.getItem(PENDING);
  sessionStorage.removeItem(PENDING);
  window.history.replaceState(window.history.state, '', pathname);
  if (!pass || pass !== expected) return null;
  try {
    return fromText(hash.slice(1 + RETURNED.length));
  } catch {
    return null;
  }
}
