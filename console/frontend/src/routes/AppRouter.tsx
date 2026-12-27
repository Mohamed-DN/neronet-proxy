import { Suspense, useMemo } from 'react';
import { useRoutes, type RouteObject } from 'react-router';

import { Skeleton } from '../ui';
import { withBoundaries } from './RouteBoundary';
import { RouteTableContext } from './routeTable';

function Routed({ routes }: { routes: RouteObject[] }) {
  const prepared = useMemo(() => withBoundaries(routes), [routes]);
  return useRoutes(prepared);
}

/**
 * The route table, drawn for the address of the router around it, with two guards against React error #426 ("a
 * component suspended while responding to synchronous input").
 *
 * A layout may wait for something on its first render: the portal frame reads the
 * lazily loaded `portal` translations, for one, and sits outside the console's own
 * Suspense boundary. A click navigation is a synchronous update, so that wait had
 * no fallback to show and the route error page appeared until the person pressed
 * Retry (owner report, 12 November 2026).
 *
 * - React Router 7's `BrowserRouter` runs navigations as transitions: the current
 *   page stays on screen while the next one loads.
 * - The outer Suspense catches any first load that still waits (a direct visit,
 *   a reload) with a quiet placeholder instead of an error.
 *
 * The data router (`createBrowserRouter`) is not used: the console has no loaders or actions, and it cost 16 kB gzip in
 * every first load.
 */
export function AppRouter({ routes }: { routes: RouteObject[] }) {
  return (
    <RouteTableContext.Provider value={routes}>
      <Suspense
        fallback={
          <div className="mx-auto max-w-2xl p-6">
            <Skeleton lines={6} />
          </div>
        }
      >
        <Routed routes={routes} />
      </Suspense>
    </RouteTableContext.Provider>
  );
}
