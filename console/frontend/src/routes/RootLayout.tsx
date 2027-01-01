import { Suspense, lazy, useEffect, useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet } from 'react-router';

import ConnectionStatus from '../components/ConnectionStatus';
import { BottomTabBar } from '../components/BottomTabBar';
import SignBar from '../components/SignBar';
import { useAuth } from '../context/AuthContext';
import { getConnectionState, subscribeToConnection } from '../services/connection';
import { fleetCounts, useFeatures, useLiveUpdates, useNodes } from '../services/queries';
import { effectiveRole } from '../services/roles';
import { Skeleton, SkipLink, cn, useLayoutSize } from '../ui';
import products from '../products.json';
import { usePageTitle } from './pageTitle';
import { useShell } from './shell';

/*
 * The add-device dialog carries a QR encoder and a key generator that no other
 * page needs, so it loads when it is first opened rather than with the shell.
 */
const AddDeviceDialog = lazy(() => import('../devices/AddDeviceDialog'));
const StandInNote = lazy(() => import('../components/StandInNote'));
const PasswordNote = lazy(() => import('../components/PasswordNote'));

/**
 * The shell every page is drawn inside.
 *
 * It owns the landmark structure - one banner (the top bar), one navigation,
 * one main region - the skip link's target, the connection indicator, the live channel and the
 * document title. It does not own the pages: they arrive through the outlet,
 * each in its own chunk and each with its own error boundary, so a page that
 * throws leaves this standing.
 */
export function RootLayout() {
  const { t } = useTranslation('chrome');
  const { user } = useAuth();
  const features = useFeatures();
  const nodes = useNodes();
  const shell = useShell();
  const size = useLayoutSize();
  const rootRef = useRef<HTMLDivElement>(null);

  // The enamel bar at the top is sticky and its height depends on the size. Whatever sticks under it (the phone's detail header, the
  // tablet's detail column) reads the height from here rather than guessing it.
  useEffect(() => {
    const root = rootRef.current;
    const bar = root?.querySelector<HTMLElement>('[data-shell-topbar]');
    if (!root || !bar) return;
    // What gets the focus must not end up behind the bars either.
    const page = document.documentElement.style;
    const apply = () => {
      root.style.setProperty('--top-bar-height', `${bar.offsetHeight}px`);
      page.scrollPaddingTop = `${bar.offsetHeight + 8}px`;
    };
    apply();
    page.scrollPaddingBottom = size === 'phone' ? '9rem' : '';
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      page.scrollPaddingTop = '';
      page.scrollPaddingBottom = '';
    };
  }, [size]);
  usePageTitle(products.NeroNet);
  // One socket for the whole console, held for as long as there is a session.
  useLiveUpdates(true);

  const counts = fleetCounts(nodes.data);
  const offline = useSyncExternalStore(subscribeToConnection, () => getConnectionState().status === 'offline');

  const bar = {
    features: features.data ?? { cloud_pc: false },
    // null until the list has arrived once: a count that nobody gave is not zero.
    nodeCount: nodes.data ? counts.total : null,
    // Who is connected is reckoned from the last word of each device: with the server away nobody's arrives.
    reachableCount: offline ? null : counts.reachable,
    quarantinedCount: counts.quarantined,
    waitingCount: counts.waiting,
    highRiskCount: counts.highRisk,
    onOpenEnrollModal: shell.openEnroll
  };

  return (
    <div
      ref={rootRef}
      data-shell-root
      data-layout={size}
      // The phone's tab bar is fixed; pages and the sticky action bar clear it by this much.
      style={
        size === 'phone'
          ? ({ '--bottom-nav-height': 'calc(3.5rem + env(safe-area-inset-bottom))' } as React.CSSProperties)
          : undefined
      }
      className="bg-surface font-sans text-content"
    >
      {/* First stop in the tab order: past the whole top bar, to the page. */}
      <SkipLink />

      <SignBar {...bar} />

      {/* tabIndex -1 so the skip link moves focus here and not only the
          viewport. Left-aligned on the grid, 1360 px at most. */}
      <main
        id="main-content"
        tabIndex={-1}
        className={cn(
          'mx-auto w-full max-w-[1360px] focus-visible:outline-focus',
          size === 'desktop' && 'px-6 pb-16 pt-9',
          size === 'tablet' && 'px-5 pb-12 pt-7',
          // Room under the page for the tab bar and for the action bar above it.
          size === 'phone' && 'overflow-x-clip px-4 pb-[calc(var(--bottom-nav-height)+5rem)] pt-5'
        )}
      >
        <ConnectionStatus className="mb-6" />
        {effectiveRole(user) === 'super-admin' && (
          <Suspense fallback={null}>
            <StandInNote className="mb-6" />
          </Suspense>
        )}
        {Boolean(user?.password_set_by_other_at) && (
          <Suspense fallback={null}>
            <PasswordNote className="mb-6" />
          </Suspense>
        )}
        <Suspense
          fallback={
            <div>
              <p className="sr-only" role="status">
                {t('page.loading')}
              </p>
              <Skeleton lines={8} />
            </div>
          }
        >
          <Outlet />
        </Suspense>
      </main>

      {size === 'phone' && <BottomTabBar {...bar} />}

      {shell.enrollOpen && (
        <Suspense fallback={null}>
          <AddDeviceDialog open onOpenChange={(open) => !open && shell.closeEnroll()} />
        </Suspense>
      )}
    </div>
  );
}
