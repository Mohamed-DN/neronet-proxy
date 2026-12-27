import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { UNSAFE_NavigationContext as NavigationContext, useLocation, type Navigator, type To } from 'react-router';

import { ConfirmDialog } from '../ui/ConfirmDialog';
import { atStake, letGo } from '../ui/Unsaved';
import { LOGIN_PATH } from './paths';

const placeOf = (): number | null => (window.history.state as { idx?: number } | null)?.idx ?? null;

/** The address is changed by the time the browser says so. It is put back first, and the question comes after. */
const back = {
  path: '',
  place: null as number | null,
  returning: false,
  ask: null as ((go: () => void) => void) | null
};
// Before the router's own listener, so that it hears nothing of a step that is not taken.
window.addEventListener(
  'popstate',
  (event) => {
    if (back.returning) {
      back.returning = false;
      event.stopImmediatePropagation();
      return;
    }
    const place = placeOf();
    if (!back.ask || !atStake() || window.location.pathname === back.path || place === null || back.place === null)
      return;
    const steps = place - back.place;
    if (steps === 0) return;
    event.stopImmediatePropagation();
    back.returning = true;
    window.history.go(-steps);
    back.ask(() => window.history.go(steps));
  },
  true
);

/**
 * Asks before a change that is not saved is lost to a link, to the search or to the browser's way back. The router has this
 * only in its data router, which costs 16 kB (AppRouter.tsx). Closing the tab is asked by the browser (ui/Unsaved.tsx).
 */
export function LeaveGuard({ children }: { children: ReactNode }) {
  const { t } = useTranslation('ui');
  const context = useContext(NavigationContext);
  const location = useLocation();
  const [asked, setAsked] = useState<{ go: () => void; kind: 'change' | 'running' } | null>(null);

  useEffect(() => {
    back.path = location.pathname;
    back.place = placeOf();
  }, [location]);
  useEffect(() => {
    back.ask = (go) => setAsked({ go, kind: atStake() ?? 'change' });
    return () => {
      back.ask = null;
    };
  }, []);

  const guarded = useMemo(() => {
    const { navigator } = context;
    const guard =
      (step: Navigator['push']): Navigator['push'] =>
      (to: To, ...rest) => {
        const path = typeof to === 'string' ? to.split(/[?#]/)[0] : to.pathname;
        const kind = atStake();
        // The end of the session is no choice: nothing could be saved after it.
        if (kind && path && path !== window.location.pathname && path !== LOGIN_PATH) {
          setAsked({ go: () => step(to, ...rest), kind });
        } else step(to, ...rest);
      };
    return {
      ...context,
      navigator: {
        createHref: navigator.createHref,
        encodeLocation: navigator.encodeLocation,
        go: navigator.go,
        push: guard(navigator.push),
        replace: guard(navigator.replace)
      }
    };
  }, [context]);

  return (
    <NavigationContext.Provider value={guarded}>
      {children}
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => !open && setAsked(null)}
        title={t('unsaved.title')}
        description={t(`unsaved.${asked?.kind ?? 'change'}`)}
        confirmLabel={t('unsaved.leave')}
        onConfirm={() => {
          letGo();
          setAsked(null);
          asked?.go();
        }}
      />
    </NavigationContext.Provider>
  );
}
