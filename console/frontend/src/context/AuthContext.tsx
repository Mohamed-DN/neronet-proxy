import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';

import { ApiError, resumeSession } from '../services/apiClient';
import {
  captureSession,
  clearSession,
  isCurrentCredential,
  readAccessToken,
  readActiveRole,
  subscribeToSession
} from '../services/authToken';
import {
  completeMfa,
  fetchCurrentUser,
  rememberRole,
  signIn,
  signInFromShared,
  signInWithPasskey,
  signOut,
  type ConsoleUser
} from '../services/session';
import { createQueryClient } from '../services/queries/client';
import { forgetSecondStep } from '../services/sharedSignIn';

/**
 * The session, as the console sees it.
 *
 * Nothing outside this file and `authToken.ts` reads or writes a token. Pages
 * ask `useAuth()` whether there is a user and what role is in scope; WP-105
 * changes how the session is carried without touching any of them.
 */

export interface AuthValue {
  user: ConsoleUser | null;
  role: string | null;
  /** Present so existing pages that read it keep working. Prefer isAuthenticated. */
  token: string | null;
  loading: boolean;
  /** The server did not say whether there is a session: undecided (`loading` stays true) and asked again. */
  away?: boolean;
  isAuthenticated: boolean;
  switchRole: (role: string) => void;
  /** Throws MfaChallenge when the account needs a TOTP code; finish with completeMfaSignIn. */
  login: (username: string, password: string) => Promise<ConsoleUser>;
  /** With what the browser brought back from the shared sign-in. Throws as login does. */
  loginFromShared: (code: string, state: string) => Promise<ConsoleUser>;
  loginWithPasskey: () => Promise<ConsoleUser>;
  completeMfaSignIn: (mfaToken: string, proof: { code: string } | { recovery_code: string }) => Promise<ConsoleUser>;
  logout: () => Promise<void>;
  /** What the server said of this session after the hidden segments were shown or hidden again. */
  noteAccess?: (access: string) => void;
  refreshUser: () => Promise<void>;
}

/** Only the server saying no ends a session; no answer, or a failing one, does not. */
const isRefusal = (error: unknown) => error instanceof ApiError && (error.status === 401 || error.status === 403);

/** No answer, a failing server or "not now": nothing is known about the session yet. */
function isAway(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status >= 500 || error.status === 408 || error.status === 429;
}

const AuthContext = createContext<AuthValue | null>(null);

function SessionQueries({ children }: { children: React.ReactNode }) {
  const [client] = useState(createQueryClient);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // StrictMode immediately mounts effects again on the same instance. A real
      // session replacement leaves this old instance unmounted; only its client
      // is cancelled and cleared, never the new session's cache.
      queueMicrotask(() => {
        if (!mounted.current) {
          void client.cancelQueries();
          client.clear();
        }
      });
    };
  }, [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [token, setToken] = useState<string | null>(() => readAccessToken());
  const [user, setUser] = useState<ConsoleUser | null>(null);
  const [role, setRole] = useState<string | null>(() => readActiveRole());
  const [loading, setLoading] = useState(true);
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const admissionTicket = useRef(0);
  const readTicket = useRef(0);
  const [away, setAway] = useState(false);
  const retry = useRef<{ timer?: number; pause: number }>({ pause: 1000 });

  // Whatever decides the session ends the asking.
  const stopAsking = useCallback(() => {
    window.clearTimeout(retry.current.timer);
    retry.current = { pause: 1000 };
    setAway(false);
  }, []);

  const forget = useCallback((clearCredential = true) => {
    if (clearCredential) clearSession();
    setToken(null);
    setUser(null);
    setRole(null);
    setSessionGeneration((generation) => generation + 1);
  }, []);

  useEffect(
    () =>
      subscribeToSession((current) => {
        if (current !== null) return;
        admissionTicket.current++;
        readTicket.current++;
        stopAsking();
        forget(false);
        setLoading(false);
      }),
    [forget, stopAsking]
  );

  const verifySession = useCallback(async () => {
    // The access token is held in memory only, so after a reload there is none:
    // the refresh cookie, if the browser still has one, gets a new one.
    const ticket = ++readTicket.current;
    const intent = admissionTicket.current;
    const currentRead = () => ticket === readTicket.current && intent === admissionTicket.current;
    let scope = captureSession();
    let undecided = false;
    const askAgain = () => {
      undecided = true;
      const { pause } = retry.current;
      retry.current = { pause: Math.min(pause * 2, 15_000), timer: window.setTimeout(verifySession, pause) };
    };
    try {
      setLoading(true);
      const saved = scope.token ?? (await resumeSession());
      if (!currentRead()) return;
      if (!saved) {
        // A token held all the same was rotated under this read: read again.
        if (readAccessToken()) askAgain();
        else forget();
        return;
      }
      scope = captureSession();
      if (scope.token !== saved) return askAgain();
      const verified = await fetchCurrentUser();
      if (!currentRead()) return;
      if (!isCurrentCredential(scope)) return askAgain();
      if (verified?.id) {
        setUser(verified);
        setRole(verified.role ?? 'user');
        setToken(readAccessToken());
        rememberRole(verified.role ?? 'user');
        setSessionGeneration((generation) => generation + 1);
      } else {
        forget();
      }
    } catch (error) {
      if (!currentRead()) return;
      // A read overtaken by another tab says nothing about the server.
      if ((error as { name?: string }).name === 'AbortError') return askAgain();
      if (isAway(error)) {
        setAway(true);
        return askAgain();
      }
      // A stored token the server will not accept is not a session. The
      // request layer has already cleared it if the refresh was refused too.
      if (isCurrentCredential(scope)) forget();
    } finally {
      if (currentRead() && !undecided) {
        stopAsking();
        setLoading(false);
      }
    }
  }, [forget, stopAsking]);

  useEffect(() => {
    void verifySession();
    return () => {
      admissionTicket.current++;
      readTicket.current++;
      window.clearTimeout(retry.current.timer);
    };
  }, [verifySession]);

  const admit = useCallback(
    async (attempt: () => Promise<ConsoleUser>) => {
      const ticket = ++admissionTicket.current;
      stopAsking();
      try {
        const signedIn = await attempt();
        forgetSecondStep();
        if (ticket !== admissionTicket.current) throw new DOMException('The sign-in was superseded', 'AbortError');
        setUser(signedIn);
        setRole(signedIn.role ?? 'user');
        setToken(readAccessToken());
        setSessionGeneration((generation) => generation + 1);
        return signedIn;
      } finally {
        if (ticket === admissionTicket.current) setLoading(false);
      }
    },
    [stopAsking]
  );

  const value = useMemo<AuthValue>(
    () => ({
      user,
      role,
      token,
      loading,
      away,
      isAuthenticated: Boolean(token && user),
      switchRole(next: string) {
        if (next === role) return;
        setRole(next);
        rememberRole(next);
        setSessionGeneration((generation) => generation + 1);
      },
      login: (username, password) => admit(() => signIn(username, password)),
      loginFromShared: (code, state) => admit(() => signInFromShared(code, state)),
      loginWithPasskey: () => admit(signInWithPasskey),
      completeMfaSignIn: (mfaToken, proof) => admit(() => completeMfa(mfaToken, proof)),
      async logout() {
        admissionTicket.current++;
        const ending = signOut();
        forgetSecondStep();
        stopAsking();
        forget(false);
        setLoading(false);
        await ending;
      },
      noteAccess(access) {
        setUser((current) => current && { ...current, compartment_access: access });
      },
      async refreshUser() {
        const ticket = ++readTicket.current;
        const intent = admissionTicket.current;
        const currentRead = () => ticket === readTicket.current && intent === admissionTicket.current;
        const scope = captureSession();
        try {
          const verified = await fetchCurrentUser();
          if (!currentRead() || !isCurrentCredential(scope)) return;
          if (verified?.id) {
            setUser(verified);
            setRole(verified.role ?? 'user');
            // A public account DTO need not expose every membership/permission
            // change. Revalidation always retires data from the previous scope.
            setSessionGeneration((generation) => generation + 1);
          } else {
            forget();
          }
        } catch (error) {
          if (!currentRead() || !isCurrentCredential(scope)) return;
          if (isRefusal(error)) forget();
          throw error;
        } finally {
          if (currentRead()) setLoading(false);
        }
      }
    }),
    [user, role, token, loading, away, forget, admit, stopAsking]
  );

  return (
    <AuthContext.Provider value={value}>
      <SessionQueries key={sessionGeneration}>{children}</SessionQueries>
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}

export default AuthContext;
