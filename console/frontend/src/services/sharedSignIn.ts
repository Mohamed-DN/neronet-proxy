/**
 * Signing in with NeroID, the shared sign-in of the Nero products (ADR 0069): what this tab has to remember while the
 * browser is over there, and what the page it comes back to has to say.
 */
import type { MfaEnrolment } from './session';

/** The browser comes back here, letter by letter: the address is registered with NeroID. */
export const SHARED_RETURN_PATH = '/oidc/callback';

export interface Leaving {
  /** A sign-in and connecting an account end at the same address. */
  purpose: 'sign_in' | 'connect';
  /** The page to go to afterwards. */
  next: string;
}

const LEFT_FOR = 'neronet-shared-sign-in';
const ASK_AGAIN = 'neronet-shared-sign-in-again';
const ENTERED = 'neronet-shared-sign-in-entered';

/** Without storage the return page says that it does not know this attempt. */
function keep(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // See above.
  }
}

function take(key: string): string | null {
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

/** An object, so that a test can stand in for leaving the page. */
export const browser = { go: (url: string) => window.location.assign(url) };

export function leaveFor(authUrl: string, leaving: Leaving): void {
  keep(LEFT_FOR, JSON.stringify(leaving));
  browser.go(authUrl);
}

export function takeLeaving(): Leaving | null {
  const raw = take(LEFT_FOR);
  return raw ? (JSON.parse(raw) as Leaving) : null;
}

/** The server wants a sign-in that is minutes old: the next one has to ask who it is, also if NeroID still knows. */
export const askAgainNextTime = (): void => keep(ASK_AGAIN, '1');
/** Until NeroID has answered: a try that failed, or that the person went back from, asked nobody. */
export function mustAskAgain(): boolean {
  try {
    return sessionStorage.getItem(ASK_AGAIN) !== null;
  } catch {
    return false;
  }
}
export const wasAsked = (): void => void take(ASK_AGAIN);

/** Whether a link may leave for NeroID by itself: once in each tab, or a sign-in that fails there would go round for ever. */
export function firstEntrance(): boolean {
  const first = take(ENTERED) === null;
  keep(ENTERED, '1');
  return first;
}

/**
 * What the next page says. In memory, so that a reload does not say it again; not cleared by reading, because the pages
 * are mounted anew when the session changes.
 */
export interface Arrival {
  /** Why the sign-in did not go, or why the session ended: a code of the server, or the error. */
  problem?: unknown;
  /** NeroNet still wants its own second step. */
  mfa?: { token: string; enrolment: MfaEnrolment | null };
  /** They came from NeroID for the first time and sign in to the account they have, to connect the two. */
  toConnect?: boolean;
  /** The account was connected ('done'), or why not. */
  connected?: unknown;
}

let arrival: Arrival = {};
export const readArrival = (): Arrival => arrival;
export const setArrival = (next: Arrival = {}): void => {
  arrival = next;
};
/** The second step is done or given up: its token and its new secret are not kept. */
export const forgetSecondStep = (): void => void delete arrival.mfa;
