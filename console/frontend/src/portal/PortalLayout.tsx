import { Suspense, lazy } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { ChevronDown, LogOut, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '../context/AuthContext';
import ConnectionStatus from '../components/ConnectionStatus';
import { dropWorks, useDropConfig } from '../drop/config';
import { usePageTitle } from '../routes/pageTitle';
import { PORTAL_PRIVACY_PATH, PORTAL_SHEET_PATH, ROUTES } from '../routes/paths';
import { effectiveRole, roleTier } from '../services/roles';
import { cn } from '../ui/cn';
import { Disclosure } from '../ui/Disclosure';
import { Logo } from '../ui/Logo';
import { LanguageSwitcher } from '../ui/LanguageSwitcher';
import { MENU_CONTENT } from '../ui/menuStyles';
import { SkipLink } from '../ui/SkipLink';
import { ThemeToggle } from '../ui/ThemeToggle';

const PasswordNote = lazy(() => import('../components/PasswordNote'));

const NAV_LINK = 'relative inline-flex min-h-11 items-center px-1 text-body text-ink focus-visible:outline-focus';
// "You are here": an ink bar on the signal band, the same band as the console's.
const ACTIVE_MARK = 'font-semibold after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-ink';

/**
 * The frame around the member pages: one narrow column, the wordmark (a link
 * home), the places to go and an account menu. The way back to the console (for
 * roles that have one) and the sign-out are on the page, not behind the menu:
 * people looked for a way out and did not find it there. The menu keeps language
 * and theme. The portal does not show the console's chrome.
 */
export default function PortalLayout() {
  const { t } = useTranslation('portal');
  const { t: tUi } = useTranslation('ui');
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const sends = dropWorks(useDropConfig().data) || pathname === ROUTES.drop;
  const isSelf = roleTier(effectiveRole(user)) === 'self';
  const name = user?.username ?? '';
  usePageTitle();

  async function signOut() {
    await logout();
    navigate('/login', { replace: true });
  }

  return (
    <div className="min-h-dvh bg-surface text-content">
      <SkipLink />
      <header className="print:hidden">
        <div className="ground-enamel bg-enamel text-ink">
          <div className="mx-auto flex w-full max-w-[640px] min-h-14 items-center justify-between gap-3 px-4">
            <Link
              to={ROUTES.me}
              aria-label={t('layout.home')}
              className="inline-flex min-h-11 items-center gap-2 rounded-control text-body font-semibold text-content focus-visible:outline-focus"
            >
              <Logo wordmark size="md" ground="enamel" decorative />
            </Link>

            <Disclosure
              align="end"
              triggerLabel={`${t('layout.account')}: ${name}`}
              trigger={
                <>
                  <span aria-hidden="true" className="max-w-[9rem] truncate">
                    {name}
                  </span>
                  <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-muted" />
                </>
              }
              triggerClassName="inline-flex h-11 items-center gap-2 rounded-control px-3 text-body text-ink hover:bg-surface-hover focus-visible:outline-focus"
              panelClassName={cn(MENU_CONTENT, 'w-64 max-w-[calc(100vw-2rem)]')}
            >
              <div className="px-3 py-2">
                <p className="break-words text-body font-medium text-ink">{name}</p>
              </div>
              <hr className="my-1 border-rule" />
              {/* Preferences change a setting and leave the menu open. */}
              <div data-keep-open="" className="flex items-center justify-between gap-3 px-3 py-1.5">
                <span className="text-caption text-muted">{tUi('language.label')}</span>
                <LanguageSwitcher variant="buttons" />
              </div>
              <div data-keep-open="" className="flex items-center justify-between gap-3 px-3 py-1.5">
                <span className="text-caption text-muted">{tUi('theme.label')}</span>
                <ThemeToggle />
              </div>
            </Disclosure>
          </div>
        </div>

        <div className="ground-signal bg-signal text-ink">
          <nav aria-label={t('layout.nav')} className="mx-auto w-full max-w-[640px] px-4">
            <ul className="flex flex-wrap gap-x-6">
              {[
                { to: ROUTES.me, label: t('layout.navDevices') },
                ...(sends ? [{ to: ROUTES.drop, label: t('layout.navDrop') }] : [])
              ].map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    // Without `end`, /me/add is still "my devices": the link stays marked there.
                    className={({ isActive }) => cn(NAV_LINK, isActive && ACTIVE_MARK)}
                  >
                    {item.label}
                  </NavLink>
                </li>
              ))}
              {!isSelf && (
                <li>
                  <Link to={ROUTES.overview} className={cn(NAV_LINK, 'gap-2')}>
                    <ShieldCheck aria-hidden="true" className="h-4 w-4 shrink-0 " />
                    {t('layout.adminConsole')}
                  </Link>
                </li>
              )}
              <li className="ms-auto">
                <button type="button" onClick={() => void signOut()} className={cn(NAV_LINK, 'gap-2')}>
                  <LogOut aria-hidden="true" className="h-4 w-4 shrink-0 text-muted" />
                  {t('layout.signOut')}
                </button>
              </li>
            </ul>
          </nav>
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="mx-auto w-full max-w-[640px] px-4 pb-8 pt-8">
        <ConnectionStatus className="mb-6 print:hidden" />
        {Boolean(user?.password_set_by_other_at) && (
          <Suspense fallback={null}>
            <PasswordNote className="mb-6 print:hidden" />
          </Suspense>
        )}
        <Outlet />
      </main>
      {/* On a phone "my devices" has a bar fixed to the bottom: room for it, so it never covers this link. */}
      <footer
        className={cn(
          'mx-auto w-full max-w-[640px] flex flex-wrap gap-x-6 px-4 pb-8 print:hidden',
          pathname === ROUTES.me && 'max-md:pb-28'
        )}
      >
        <Link
          to={PORTAL_PRIVACY_PATH}
          className="inline-flex min-h-11 items-center text-body text-muted underline focus-visible:outline-focus"
        >
          {t('layout.privacy')}
        </Link>
        <Link
          to={PORTAL_SHEET_PATH}
          className="inline-flex min-h-11 items-center text-body text-muted underline focus-visible:outline-focus"
        >
          {t('layout.sheet')}
        </Link>
        {!sends && (
          <Link
            to={ROUTES.drop}
            className="inline-flex min-h-11 items-center text-body text-muted underline focus-visible:outline-focus"
          >
            {t('layout.navDrop')}
          </Link>
        )}
      </footer>
    </div>
  );
}
