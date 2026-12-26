import { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useNavigate, useSearchParams } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { startSharedSignIn } from '../services/queries/sharedSignIn';
import { firstEntrance, leaveFor, mustAskAgain } from '../services/sharedSignIn';
import { Logo } from '../ui';
import { LOGIN_PATH, NEXT_PARAM, ROUTES } from './paths';
import { ServerAway } from './RequireAuth';

/** The two words that the address may carry. It names no person and no other page. */
const PLACES = new Map<string | null, string>([
  ['me', ROUTES.me],
  ['dispositivo', ROUTES.meAdd]
]);

/** This page is mounted anew when the attempt to resume a session ends. */
let leaving = false;

/**
 * `/entra?a=me`: a link from NeroID that goes to a page here and signs in on the way (ADR 0069). Whoever is signed in
 * stays who they are. It leaves for NeroID once in each tab; after that, and for anything else, there is the ordinary page.
 */
export default function EnterRoute() {
  const { t } = useTranslation('signin');
  const { loading, away, isAuthenticated } = useAuth();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const next = PLACES.get(params.get('a'));
  const ordinary = useCallback(() => {
    leaving = false;
    void navigate(`${LOGIN_PATH}?${NEXT_PARAM}=${encodeURIComponent(next ?? '')}`, { replace: true });
  }, [next, navigate]);

  useEffect(() => {
    if (!next || loading || away || isAuthenticated || leaving) return;
    if (!firstEntrance()) return ordinary();
    leaving = true;
    // Its button says what is wrong, if anything is.
    startSharedSignIn(mustAskAgain()).then(({ authUrl }) => leaveFor(authUrl, { purpose: 'sign_in', next }), ordinary);
  }, [next, loading, away, isAuthenticated, ordinary]);

  // A browser that kept the page shows it again when the person goes back from NeroID.
  useEffect(() => {
    const back = ({ persisted }: PageTransitionEvent) => {
      if (persisted) ordinary();
    };
    window.addEventListener('pageshow', back);
    return () => window.removeEventListener('pageshow', back);
  }, [ordinary]);

  if (!next) return <Navigate to={LOGIN_PATH} replace />;
  if (away) return <ServerAway />;
  if (isAuthenticated) return <Navigate to={next} replace />;
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-plate p-6 text-ink">
      <Logo wordmark size={40} />
      <p role="status" className="text-lead">
        {t('leaving')}
      </p>
    </main>
  );
}
