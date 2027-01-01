import { apiRequest } from './apiClient';
import { currentAlertHash, unsubscribeBrowser } from './browserAlerts';
import {
  beginSessionIntent,
  captureSession,
  clearSession,
  isCurrentAuthority,
  readAccessToken,
  storeAccessToken,
  storeActiveRole,
  storeSession
} from './authToken';
import { askDevice } from './passkeys';
import { SESSION_MS, timedFetch } from './timedFetch';
import {
  BROWSER_PROTOCOL,
  adoptedSelection,
  beginBrowserOperation,
  browserHeaders,
  ensureBrowserContext,
  expectedForIntent,
  forgetSelection,
  rememberSelection,
  resyncBrowserContext,
  isLatestOperation,
  selectCandidate,
  type BrowserOperation,
  type Selection
} from './browserContext';

/**
 * Sign-in, sign-out and "who am I".
 *
 * Separate from `apiClient` because these three are the only calls that touch
 * the session rather than merely carry it.
 */

export interface ConsoleUser {
  id: string;
  username: string;
  role?: string;
  /** The user's role in their organisation, or null. The server authorises with this first. */
  org_role?: string | null;
  totp_enabled?: boolean;
  /** When somebody else took the authenticator of this account away, and who. */
  authenticator_reset_at?: string | null;
  authenticator_reset_by?: string | null;
  [key: string]: unknown;
}

interface LoginResponse {
  token?: string;
  refreshToken?: string;
  /** Browser-v2: a candidate issuance, adopted only by an explicit selection. */
  candidate?: Selection;
  /** Browser-v2: the issuance that follows this session's, already selected by the server. */
  selected?: Selection;
  user?: ConsoleUser;
  error?: string;
  mfa_required?: boolean;
  mfa_setup_required?: boolean;
  mfa_token?: string;
}

/**
 * The password was right, and the account needs a TOTP code before a session is
 * issued. `setupRequired` means it has no authenticator yet and must enrol one now.
 * The token proves the password step only and is spent by the sign-in it completes.
 */
export class MfaChallenge extends Error {
  readonly mfaToken: string;
  readonly setupRequired: boolean;

  constructor(mfaToken: string, setupRequired: boolean) {
    super('A code from your authenticator is required');
    this.name = 'MfaChallenge';
    this.mfaToken = mfaToken;
    this.setupRequired = setupRequired;
  }
}

export interface MfaEnrolment {
  secret: string;
  qrDataUrl: string;
  otpauthUri: string;
  recoveryCodes: string[];
}

/*
 * That somebody signed in here and did not press the button to sign out: nothing secret, only what lets the sign-in
 * page say that the session ended by itself, also after the page is loaded anew.
 */
const SIGNED_IN = 'neronet-signed-in';

function signedIn(yes: boolean): void {
  try {
    if (yes) localStorage.setItem(SIGNED_IN, '1');
    else localStorage.removeItem(SIGNED_IN);
  } catch {
    // Without storage the sign-in page just does not say it.
  }
}

/** Asked by the sign-in page, where it means that the session which was here is over. */
export function wasSignedIn(): boolean {
  try {
    return localStorage.getItem(SIGNED_IN) !== null;
  } catch {
    return false;
  }
}

function adoptSession(body: LoginResponse | undefined): ConsoleUser {
  if (!body?.token || !body.user) {
    throw new Error(body?.error || 'The control plane did not return a session');
  }
  // The refresh token in the body is for API clients; the console relies on the
  // HttpOnly cookie set with the same response and keeps nothing else.
  storeSession({ token: body.token, role: body.user.role ?? 'user' });
  signedIn(true);
  return body.user;
}

// Browser-v2: the admitted sign-in operation travels with its in-memory MFA
// challenge so that the second factor completes that exact intent.
const pendingMfaOperations = new Map<string, BrowserOperation>();

/**
 * Admit an intent expecting the server's current selection. Another tab may change
 * it at any moment (a new tab resumes by rotating): on that marked refusal the
 * context was resynchronised, so one more attempt names the fresh predecessor.
 */
async function beginWithCurrentExpectation(kind: BrowserOperation['kind']): Promise<BrowserOperation> {
  try {
    return await beginBrowserOperation(kind, await expectedForIntent());
  } catch (error) {
    if ((error as { status?: number }).status !== 409) throw error;
    return beginBrowserOperation(kind, await expectedForIntent());
  }
}

/**
 * Adopt a v2 candidate only if no later intent exists in this browser, then let
 * the server compare-and-set it. A late response (its cookies already stored by
 * the browser) is simply never selected, so it grants nothing.
 */
async function adoptCandidate(
  operation: BrowserOperation,
  body: LoginResponse | undefined,
  snapshot: ReturnType<typeof captureSession>
): Promise<ConsoleUser> {
  if (!body?.candidate || !body.user) throw new Error(body?.error || 'The control plane did not return a session');
  if (!isCurrentAuthority(snapshot) || !(await isLatestOperation(operation)))
    throw new DOMException('A newer sign-in replaced this one', 'AbortError');
  const selected = await selectCandidate(operation);
  storeSession({ token: selected.issuance_id, role: body.user.role ?? 'user' });
  signedIn(true);
  return body.user;
}

/** The first step of a sign-in: a password, what the browser brought back from NeroID, or the answer of a passkey. */
type FirstStep = {
  path: '/auth/login' | '/auth/oidc/callback' | '/auth/passkeys/sign-in';
  body: Record<string, unknown>;
};

async function signInBrowser({ path, body: proof }: FirstStep): Promise<ConsoleUser> {
  beginSessionIntent();
  const snapshot = captureSession();
  const operation = await beginWithCurrentExpectation('login');
  const body = await apiRequest<LoginResponse>(path, {
    method: 'POST',
    body: { ...proof, operation_id: operation.operation_id }
  });
  if (body?.mfa_required && body.mfa_token) {
    pendingMfaOperations.set(body.mfa_token, operation);
    throw new MfaChallenge(body.mfa_token, Boolean(body.mfa_setup_required));
  }
  return adoptCandidate(operation, body, snapshot);
}

async function signInWith(step: FirstStep): Promise<ConsoleUser> {
  if (BROWSER_PROTOCOL) return signInBrowser(step);
  beginSessionIntent();
  const snapshot = captureSession();
  const body = await apiRequest<LoginResponse>(step.path, {
    method: 'POST',
    body: step.body
  });
  if (!isCurrentAuthority(snapshot)) throw new DOMException('The console session changed during sign-in', 'AbortError');

  if (body?.mfa_required && body.mfa_token) {
    throw new MfaChallenge(body.mfa_token, Boolean(body.mfa_setup_required));
  }
  return adoptSession(body);
}

/** Throws MfaChallenge when the account needs a TOTP code to finish signing in. */
export const signIn = (username: string, password: string): Promise<ConsoleUser> =>
  signInWith({ path: '/auth/login', body: { username, password } });

/** The same with what the browser brought back from the shared sign-in. */
export const signInFromShared = (code: string, state: string): Promise<ConsoleUser> =>
  signInWith({ path: '/auth/oidc/callback', body: { code, state } });

/** The device shows the passkeys it has for this address, so no name is asked for, and no second step follows. */
export async function signInWithPasskey(): Promise<ConsoleUser> {
  const response = await askDevice('get', '/auth/passkeys/sign-in/start');
  return signInWith({ path: '/auth/passkeys/sign-in', body: { response } });
}

/** Start enrolling an authenticator, during a sign-in that requires one. */
export async function startMfaEnrolment(mfaToken: string): Promise<MfaEnrolment> {
  return apiRequest<MfaEnrolment>('/auth/mfa/setup', { method: 'POST', body: { mfa_token: mfaToken } });
}

/** Finish a sign-in with a TOTP code, or a recovery code for an enrolled account. */
export async function completeMfa(
  mfaToken: string,
  proof: { code: string } | { recovery_code: string }
): Promise<ConsoleUser> {
  if (BROWSER_PROTOCOL) {
    const operation = pendingMfaOperations.get(mfaToken);
    if (!operation) throw new DOMException('This sign-in is no longer current', 'AbortError');
    const snapshot = captureSession();
    const body = await apiRequest<LoginResponse>('/auth/mfa/verify', {
      method: 'POST',
      body: { mfa_token: mfaToken, ...proof, operation_id: operation.operation_id }
    });
    pendingMfaOperations.delete(mfaToken);
    return adoptCandidate(operation, body, snapshot);
  }
  beginSessionIntent();
  const snapshot = captureSession();
  const body = await apiRequest<LoginResponse>('/auth/mfa/verify', {
    method: 'POST',
    body: { mfa_token: mfaToken, ...proof }
  });
  if (!isCurrentAuthority(snapshot)) throw new DOMException('The console session changed during MFA', 'AbortError');
  return adoptSession(body);
}

export type AuthenticatorProof = { current_password: string; recovery_code?: string } | { current_code: string };

/** The same for somebody who is signed in: a first authenticator, or a new one in place of the old. */
export const startAuthenticator = (proof: AuthenticatorProof): Promise<MfaEnrolment> =>
  apiRequest<MfaEnrolment>('/auth/mfa/setup', { method: 'POST', body: proof });

/** A code of the new authenticator makes it count. The server answers with a new credential of this same session. */
export async function confirmAuthenticator(code: string): Promise<void> {
  const operation = BROWSER_PROTOCOL ? await beginWithCurrentExpectation('mfa') : null;
  const body = await apiRequest<LoginResponse>('/auth/mfa/verify', {
    method: 'POST',
    body: { code, ...(operation ? { operation_id: operation.operation_id } : {}) }
  });
  if (!operation) {
    adoptSession(body);
    return;
  }
  if (!body?.selected) throw new Error('The control plane did not return a session');
  await rememberSelection(body.selected);
  storeAccessToken(body.selected.issuance_id);
}

export async function fetchCurrentUser(): Promise<ConsoleUser | null> {
  const body = await apiRequest<{ user?: ConsoleUser }>('/auth/me');
  if (body?.user?.id) signedIn(true);
  return body?.user ?? null;
}

/**
 * Whoever uses this browser next is not told what waits for the person who leaves. Answers with what the server knows
 * this browser by, for the sign-out request to name. If that never arrives, the push service tells it at the next alert.
 */
async function endAlertsHere(): Promise<{ alert_browser?: string }> {
  // A browser that does not answer must not keep the server from ending the session.
  const late = new Promise<null>((resolve) => setTimeout(resolve, 1000, null));
  const hash = await Promise.race([currentAlertHash().catch(() => null), late]);
  if (!hash) return {};
  void unsubscribeBrowser();
  return { alert_browser: hash };
}

export async function signOut(): Promise<void> {
  // First: the session ends below, and whoever reads that must already know that it was asked for.
  signedIn(false);
  if (BROWSER_PROTOCOL) {
    // After a reload nothing is held in memory yet; the adopted selection still names it.
    const family = adoptedSelection();
    const issuance = readAccessToken() ?? family?.issuance_id ?? null;
    beginSessionIntent();
    clearSession();
    pendingMfaOperations.clear();
    // Locally first: a tombstone keeps a reload from resuming this session even if
    // the server cannot be told below.
    await forgetSelection(issuance).catch(() => undefined);
    const alerts = await endAlertsHere();
    try {
      let target = issuance;
      for (let attempt = 0; target && attempt < 2; attempt++) {
        try {
          const operation = await beginBrowserOperation('logout', target);
          const response = await timedFetch(
            '/api/auth/logout',
            {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', ...browserHeaders(target) },
              body: JSON.stringify({ operation_id: operation.operation_id, ...alerts })
            },
            SESSION_MS
          );
          if (response.status !== 409) break;
        } catch (error) {
          if ((error as { status?: number }).status !== 409) throw error;
        }
        // Another tab rotated this same family meanwhile: sign out its current issuance.
        await resyncBrowserContext();
        const record = await ensureBrowserContext();
        const now = record.selected ?? record.hidden ?? null;
        target = now && family && now.sid === family.sid && now.issuance_id !== target ? now.issuance_id : null;
        if (target) await forgetSelection(target);
      }
    } catch {
      // As below: the local session ends whether or not the server was told.
    }
    return;
  }
  const bearer = readAccessToken();
  beginSessionIntent();
  clearSession();
  const alerts = await endAlertsHere();
  try {
    await apiRequest('/auth/logout', {
      method: 'POST',
      headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
      body: alerts
    });
  } catch {
    // The local session ends whether or not the server was told. A network
    // failure that left the token in place would keep an operator signed in
    // after they asked not to be.
  }
}

export function rememberRole(role: string): void {
  storeActiveRole(role);
}
