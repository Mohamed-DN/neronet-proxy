import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useLocation, useSearchParams } from 'react-router';

import { useAuth } from '../context/AuthContext';
import { ApiError } from '../services/apiClient';
import { causeOf, tooMany } from '../services/because';
import { MfaChallenge, startMfaEnrolment, wasSignedIn, type MfaEnrolment } from '../services/session';
import { readArrival, setArrival } from '../services/sharedSignIn';
import { AuthenticatorSetup } from '../components/AuthenticatorSetup';
import { Button, LanguageSwitcher, Logo, ThemeToggle } from '../ui';
import { LoginBrandMap } from './LoginBrandMap';
import { NEXT_PARAM, ROUTES, safeNextPath } from './paths';
import { ServerAway } from './RequireAuth';

// The words of the shared sign-in are not needed to draw the page, so the form does not wait for them.
const SharedSignInButton = lazy(() => import('./SharedSignInButton'));
const SharedProblem = lazy(() => import('./SharedProblem'));

const INPUT_CLASS =
  'w-full min-h-12 rounded-control border border-border-strong bg-plate px-3.5 py-2.5 text-lead text-content placeholder:text-subtle focus-visible:outline-focus';

interface PlainError {
  message: string;
  /** The server's own words, shown as a secondary line only for a server fault. */
  detail: string | null;
}

/**
 * Turns a failed sign-in into words a person can act on. A server that cannot
 * be reached is named as such; a server fault keeps its own text as a small
 * detail; anything else gets the plain fallback, never the raw message alone.
 */
function plainError(err: unknown, fallback: string, t: (key: string) => string): PlainError {
  if (err instanceof ApiError && err.isUnreachable) return { message: t('login.unreachable'), detail: null };
  // Not a wrong password: the server did not look at it.
  if (causeOf(err) === 'many') return { message: tooMany(err), detail: null };
  if (err instanceof ApiError && err.status >= 500) return { message: fallback, detail: err.message };
  return { message: fallback, detail: null };
}

/** The server looked at what was typed and said no: only then is it "wrong". */
const wrongPassword = (err: unknown) => err instanceof ApiError && err.status === 401;
const wrongCode = (err: unknown) => wrongPassword(err) && /^Invalid (TOTP|recovery) code$/.test((err as Error).message);

function PlainErrorAlert({ error }: { error: PlainError }) {
  return (
    <p role="alert" className="rounded-control bg-danger-subtle p-3.5 text-body text-danger">
      {error.message}
      {error.detail && <span className="mt-1 block text-micro text-muted">{error.detail}</span>}
    </p>
  );
}

interface MfaStep {
  token: string;
  enrolment: MfaEnrolment | null;
}

/**
 * The sign-in screen.
 *
 * It is a route of its own so that an expired session redirects here with the
 * address the operator asked for, and returns them to it afterwards, rather
 * than replacing the whole console with a form and then dropping them on the
 * overview.
 */
export default function LoginRoute() {
  const { t } = useTranslation('chrome');
  const { login, completeMfaSignIn, isAuthenticated, loading, away } = useAuth();
  const [params] = useSearchParams();
  const location = useLocation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<PlainError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Set once the password is accepted and the account needs a TOTP code. With
  // `enrolment`, the account has no authenticator yet and enrols one here.
  const [mfa, setMfa] = useState<MfaStep | null>(() => readArrival().mfa ?? null);
  // Why the shared sign-in did not go, or is needed instead of the password.
  const [problem, setProblem] = useState<unknown>(() => readArrival().problem);
  const [code, setCode] = useState('');
  const [useRecovery, setUseRecovery] = useState(false);
  // Enrolment: the recovery codes are shown once, so leaving needs to be deliberate.
  const [codesSaved, setCodesSaved] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  // Somebody who came from NeroID and has an account here connects the two next: that is done under My devices.
  const [toConnect] = useState(
    () => readArrival().toConnect || (problem as { code?: string } | undefined)?.code === 'first_time'
  );
  const next = readArrival().toConnect ? ROUTES.me : safeNextPath(params.get(NEXT_PARAM));

  useEffect(() => {
    usernameRef.current?.focus();
    document.title = t('page.title', { page: t('login.submit') });
  }, [t, away]);

  // Moves focus to the code field when the MFA step replaces the password form, so a
  // keyboard or screen reader user lands where the next input is expected.
  useEffect(() => {
    if (mfa) codeRef.current?.focus();
  }, [mfa, useRecovery]);

  if (away) return <ServerAway />;

  if (isAuthenticated) {
    // The fragment (a NeroDrop link) is re-attached here; it never went to the server.
    return <Navigate to={`${next}${location.hash}`} replace />;
  }

  // What NeroID says about a session that came from there takes the place of this line.
  const sessionOver = !loading && !mfa && !error && !submitting && problem === undefined && wasSignedIn();

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    setProblem(undefined);
    // The page is drawn anew when they are in, so it is kept there.
    setArrival(toConnect ? { toConnect } : {});
    try {
      await login(username, password);
      // The redirect happens through isAuthenticated on the next render, so a
      // sign-in that succeeded and a session that was already there land the
      // operator in the same place.
    } catch (err) {
      if (err instanceof MfaChallenge) {
        try {
          const enrolment = err.setupRequired ? await startMfaEnrolment(err.mfaToken) : null;
          setMfa({ token: err.mfaToken, enrolment });
          setPassword('');
        } catch (enrolErr) {
          setError(plainError(enrolErr, t('login.failed'), t));
        }
      } else if (err instanceof ApiError && ['use_shared_sign_in', 'blocked_there'].includes(err.code ?? '')) {
        setProblem(err.code);
      } else {
        setError(plainError(err, t(wrongPassword(err) ? 'login.wrong' : 'login.failed'), t));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfaSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!mfa) return;
    setSubmitting(true);
    setError(null);
    try {
      const proof = useRecovery ? { recovery_code: code.trim() } : { code: code.replace(/\s+/g, '') };
      await completeMfaSignIn(mfa.token, proof);
    } catch (err) {
      setError(plainError(err, t(wrongCode(err) ? 'login.mfa.wrong' : 'login.mfa.failed'), t));
    } finally {
      setSubmitting(false);
    }
  };

  const startOver = () => {
    // The pending enrolment is replaced next time, so the codes on screen would stop working.
    if (mfa?.enrolment && !confirmDiscard) {
      setConfirmDiscard(true);
      return;
    }
    setCodesSaved(false);
    setConfirmDiscard(false);
    setArrival();
    setMfa(null);
    setCode('');
    setUseRecovery(false);
    setError(null);
  };

  return (
    <div className="min-h-dvh bg-plate font-sans text-ink lg:grid lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <section
        aria-label={t('login.brandLabel')}
        className="ground-signal relative h-44 overflow-hidden bg-signal lg:h-auto lg:min-h-dvh"
      >
        <LoginBrandMap className="absolute inset-0 h-full w-full max-lg:left-auto max-lg:w-1/2" />
        <h1 className="relative px-6 pt-7 text-ink lg:px-10 lg:pt-10">
          <Logo wordmark size={40} ground="signal" />
        </h1>
      </section>

      <main className="flex flex-col px-6 pb-10 lg:px-14">
        <div className="flex justify-end gap-3 pt-4 lg:pt-8">
          <LanguageSwitcher variant="buttons" />
          <ThemeToggle />
        </div>
        <div className="my-auto w-full max-w-md space-y-7 self-center py-8">
          <h2 className="text-display font-extrabold text-ink">{t('login.subtitle')}</h2>

          {sessionOver && (
            <p role="status" className="rounded-control bg-surface-sunken p-3.5 text-body text-content">
              {t('ui:why.session')}
            </p>
          )}

          {!mfa && problem !== undefined && (
            <Suspense fallback={null}>
              <SharedProblem problem={problem} />
            </Suspense>
          )}

          {mfa ? (
            <form onSubmit={handleMfaSubmit} className="space-y-4">
              {mfa.enrolment ? (
                <AuthenticatorSetup enrolment={mfa.enrolment} saved={codesSaved} onSaved={setCodesSaved} />
              ) : (
                <p className="text-body text-content">
                  {useRecovery ? t('login.mfa.recoveryPrompt') : t('login.mfa.prompt')}
                </p>
              )}

              <div className="space-y-1.5">
                <label htmlFor="login-mfa-code" className="block text-body font-semibold text-content">
                  {useRecovery ? t('login.mfa.recoveryLabel') : t('login.mfa.codeLabel')}
                </label>
                <input
                  id="login-mfa-code"
                  type="text"
                  ref={codeRef}
                  required
                  inputMode={useRecovery ? 'text' : 'numeric'}
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              {error && <PlainErrorAlert error={error} />}

              <Button
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                loading={submitting}
                loadingLabel={t('login.working')}
                disabled={Boolean(mfa.enrolment) && !codesSaved}
              >
                {mfa.enrolment ? t('login.mfa.enrolSubmit') : t('login.mfa.submit')}
              </Button>

              <div className="flex justify-between text-micro">
                {!mfa.enrolment && (
                  <button
                    type="button"
                    className="text-muted underline"
                    onClick={() => {
                      setUseRecovery((v) => !v);
                      setCode('');
                    }}
                  >
                    {useRecovery ? t('login.mfa.useCode') : t('login.mfa.useRecovery')}
                  </button>
                )}
                {confirmDiscard ? (
                  <div className="space-y-1.5">
                    <p role="status" className="text-danger">
                      {t('login.mfa.discardWarning')}
                    </p>
                    <button type="button" className="text-danger underline" onClick={startOver}>
                      {t('login.mfa.discardConfirm')}
                    </button>
                  </div>
                ) : (
                  <button type="button" className="text-muted underline" onClick={startOver}>
                    {t('login.mfa.startOver')}
                  </button>
                )}
              </div>
            </form>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5">
              <div className="space-y-1.5">
                <label htmlFor="login-username" className="block text-body font-semibold text-content">
                  {t('login.username')}
                </label>
                <input
                  id="login-username"
                  ref={usernameRef}
                  type="text"
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="login-password" className="block text-body font-semibold text-content">
                  {t('login.password')}
                </label>
                <input
                  id="login-password"
                  type="password"
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>

              {error && <PlainErrorAlert error={error} />}

              <Button
                type="submit"
                variant="primary"
                size="lg"
                fullWidth
                loading={submitting}
                loadingLabel={t('login.working')}
              >
                {t('login.submit')}
              </Button>
              <Suspense fallback={null}>
                <SharedSignInButton next={`${next}${location.hash}`} problem={problem} onProblem={setProblem} />
              </Suspense>
            </form>
          )}
        </div>
      </main>
    </div>
  );
}
