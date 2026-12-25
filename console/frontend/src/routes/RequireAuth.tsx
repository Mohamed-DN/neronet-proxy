import { useTranslation } from 'react-i18next';
import { Navigate, Outlet, useLocation } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { Logo, Skeleton } from '../ui';
import { LOGIN_PATH, NEXT_PARAM } from './paths';

/**
 * The server does not say whether there is a session. No sign-in form: it would
 * invite somebody to replace a session that is most likely still good.
 */
export function ServerAway() {
  const { t } = useTranslation('chrome');
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-plate p-6 text-center text-ink">
      <Logo wordmark size={40} />
      <h1 className="text-lead font-semibold">{t('away.title')}</h1>
      <p role="status" className="max-w-md text-body">
        {t('away.body')}
      </p>
    </main>
  );
}

/**
 * The gate in front of every page that is not the sign-in screen.
 *
 * The address the operator asked for is carried to the sign-in form and
 * restored afterwards, so a link to a node survives an expired session instead
 * of dropping its recipient on the overview.
 */
export function RequireAuth() {
  const { t } = useTranslation('chrome');
  const { isAuthenticated, loading, away } = useAuth();
  const location = useLocation();

  if (away) return <ServerAway />;
  if (loading) {
    return (
      <div className="min-h-screen bg-surface p-6">
        <p className="sr-only" role="status">
          {t('page.loading')}
        </p>
        <Skeleton lines={6} />
      </div>
    );
  }

  if (!isAuthenticated) {
    const next = `${location.pathname}${location.search}`;
    // The fragment (a NeroDrop link's key) rides in the sign-in address's own fragment: it must
    // never enter the query string, which reaches the reverse proxy's access log.
    return <Navigate to={`${LOGIN_PATH}?${NEXT_PARAM}=${encodeURIComponent(next)}${location.hash}`} replace />;
  }

  return <Outlet />;
}
