import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { finishConnecting } from '../services/queries/sharedSignIn';
import { MfaChallenge, startMfaEnrolment } from '../services/session';
import { setArrival, takeLeaving, wasAsked } from '../services/sharedSignIn';
import { Logo } from '../ui';
import { LOGIN_PATH, NEXT_PARAM, ROUTES } from './paths';

function loginPath(next: string): string {
  // A fragment (a NeroDrop link's key) stays one: it must never enter a query string.
  const { pathname, search, hash } = new URL(next, window.location.origin);
  return `${LOGIN_PATH}?${NEXT_PARAM}=${encodeURIComponent(pathname + search)}${hash}`;
}

/**
 * What the browser brought back works once. This page is mounted anew when the session changes, and the router goes on
 * knowing the address the page was opened with.
 */
let handled = '';

/**
 * Where NeroID sends the browser back to. It asks nothing: it finishes what was started, and the page it goes on to says
 * how it went.
 */
export default function SharedReturnRoute() {
  const { t } = useTranslation('signin');
  const { loading, isAuthenticated, loginFromShared, refreshUser } = useAuth();
  const { search } = useLocation();
  const navigate = useNavigate();

  // At once, before anything is awaited: the code must not stay in the address or in the history.
  useEffect(() => {
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }, []);

  useEffect(() => {
    // The session of before is being looked for: connecting needs it, and a sign-in must come after it.
    if (loading || (search && handled === search)) return;
    handled = search;
    const go = (to: string) => void navigate(to, { replace: true });
    if (!search) return go(LOGIN_PATH);

    const params = new URLSearchParams(search);
    const code = params.get('code');
    const state = params.get('state');
    const left = takeLeaving();
    if (code) wasAsked();
    const missing = params.has('error') ? 'refused_there' : 'attempt_unknown';

    const signIn = async (next: string) => {
      setArrival();
      if (!code || !state) {
        setArrival({ problem: missing });
        return go(loginPath(next));
      }
      try {
        await loginFromShared(code, state);
        go(next);
      } catch (error) {
        try {
          if (!(error instanceof MfaChallenge)) throw error;
          const enrolment = error.setupRequired ? await startMfaEnrolment(error.mfaToken) : null;
          setArrival({ mfa: { token: error.mfaToken, enrolment } });
        } catch (problem) {
          setArrival({ problem });
        }
        go(loginPath(next));
      }
    };

    const connect = async (next: string) => {
      if (!isAuthenticated) {
        setArrival({ problem: 'attempt_unknown' });
        return go(loginPath(next));
      }
      try {
        if (!code || !state) setArrival({ connected: missing });
        else {
          await finishConnecting(code, state);
          setArrival({ connected: 'done' });
          // The groups there may have given another role.
          await refreshUser().catch(() => undefined);
        }
      } catch (problem) {
        setArrival({ connected: problem });
      }
      go(next);
    };

    if (left?.purpose === 'connect') void connect(left.next);
    else void signIn(left?.next ?? ROUTES.overview);
  }, [loading, isAuthenticated, search, loginFromShared, refreshUser, navigate]);

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-plate p-6 text-ink">
      <Logo wordmark size={40} />
      <p role="status" className="text-lead">
        {t('returning')}
      </p>
    </main>
  );
}
