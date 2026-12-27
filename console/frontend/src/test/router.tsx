import { BrowserRouter, type RouteObject } from 'react-router';
import type { ReactNode } from 'react';

import { AppRouter } from '../routes/AppRouter';

/**
 * A route table at an address, drawn as App draws it: the browser router around the session, the routes inside. `around`
 * is what App puts between the two.
 */
export function testRouter(routes: RouteObject[], at: string) {
  // Past any spy that a test has put on the history: it watches what the console does, not where the test starts.
  History.prototype.replaceState.call(window.history, null, '', at);
  return {
    get location() {
      return window.location;
    },
    back: () => window.history.back(),
    element: (around: (routed: ReactNode) => ReactNode = (routed) => routed) => (
      <BrowserRouter>{around(<AppRouter routes={routes} />)}</BrowserRouter>
    )
  };
}
