import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Outlet, useMatches } from 'react-router';

import { because } from '../services/because';
import ConnectionStatus from '../components/ConnectionStatus';
import { BottomTabBar } from '../components/BottomTabBar';
import SignBar from '../components/SignBar';
import { useAuth } from '../context/AuthContext';
import { api } from '../services/api';
import { fleetCounts, useFeatures, useLiveUpdates, useNodes } from '../services/queries';
import { ConfirmDialog, Skeleton, SkipLink, cn, useLayoutSize, useToast } from '../ui';
import { useShell } from './shell';

/*
 * The add-device dialog carries a QR encoder and a key generator that no other
 * page needs, so it loads when it is first opened rather than with the shell.
 */
const AddDeviceDialog = lazy(() => import('../devices/AddDeviceDialog'));
const PasswordNote = lazy(() => import('../components/PasswordNote'));

/** Set on a route to name the page in the document title. */
export interface RouteHandle {
  titleKey?: string;
}

const WIPE_PHRASE = 'DELETE MY ACCOUNT';

function usePageTitle(): void {
  const { t } = useTranslation('chrome');
  const matches = useMatches();

  useEffect(() => {
    const match = [...matches].reverse().find((entry) => (entry.handle as RouteHandle | undefined)?.titleKey);
    const titleKey = (match?.handle as RouteHandle | undefined)?.titleKey;
    document.title = titleKey ? t('page.title', { page: t(titleKey) }) : 'NeroNet';
  }, [matches, t]);
}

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
  const { user, logout } = useAuth();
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
    const apply = () => root.style.setProperty('--top-bar-height', `${bar.offsetHeight}px`);
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [size]);
  const { notify } = useToast();
  const [wipeOpen, setWipeOpen] = useState(false);
  const [wipeBusy, setWipeBusy] = useState(false);
  const [wipeFailed, setWipeFailed] = useState<unknown>(null);

  usePageTitle();
  // One socket for the whole console, held for as long as there is a session.
  useLiveUpdates(true);

  const counts = fleetCounts(nodes.data);

  /*
   * Deleting the account is irreversible, so it is asked for in a dialog that
   * needs the exact phrase. The control plane performs the deletion and the
   * console reports only what it confirmed. A failure stays on screen, inside
   * the dialog, so the operator knows nothing was removed.
   */
  const handleWipe = async (password: string) => {
    setWipeBusy(true);
    setWipeFailed(null);
    try {
      await api.nuke.userSelfDestruct(WIPE_PHRASE, true, password);
    } catch (err) {
      setWipeBusy(false);
      setWipeFailed(err);
      return;
    }
    setWipeBusy(false);
    setWipeOpen(false);
    shell.disarmNuke();
    notify(t('wipe.done'), { tone: 'success' });
    await logout();
  };

  const bar = {
    features: features.data ?? { cloud_pc: false },
    // null until the list has arrived once: a count that nobody gave is not zero.
    nodeCount: nodes.data ? counts.total : null,
    reachableCount: counts.reachable,
    quarantinedCount: counts.quarantined,
    waitingCount: counts.waiting,
    highRiskCount: counts.highRisk,
    nukeArmed: shell.nukeArmed,
    nukeScheduledAt: shell.nukeScheduledAt,
    onExecuteWipe: () => setWipeOpen(true),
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

      <ConfirmDialog
        open={wipeOpen}
        onOpenChange={(open) => {
          if (!wipeBusy) setWipeOpen(open);
        }}
        title={t('wipe.title')}
        description={t('wipe.body')}
        confirmPhrase={WIPE_PHRASE}
        confirmLabel={t('wipe.confirm')}
        tone="danger"
        busy={wipeBusy}
        askPassword
        passwordError={wipeFailed}
        onConfirm={(password) => void handleWipe(password)}
      >
        {Boolean(wipeFailed) && (
          <p role="alert" className="rounded-control bg-danger-subtle p-3 text-caption text-danger">
            {because(t('wipe.failed'), wipeFailed)}
          </p>
        )}
      </ConfirmDialog>

      {size === 'phone' && <BottomTabBar {...bar} />}

      {shell.enrollOpen && (
        <Suspense fallback={null}>
          <AddDeviceDialog open onOpenChange={(open) => !open && shell.closeEnroll()} />
        </Suspense>
      )}
    </div>
  );
}
