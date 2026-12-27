import { useContext, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { matchRoutes, useLocation, type Params } from 'react-router';

import { RouteTableContext } from './routeTable';

/** Set on a route to name the page in the document title. */
export interface RouteHandle {
  /** From the address, for a page that holds several. */
  titleKey?: string | ((params: Params) => string);
}

/**
 * "Page · NeroNet" from the route's handle, for both frames. `otherwise` is the title of a route that names no page;
 * without it such a route is left to name itself.
 */
export function usePageTitle(otherwise?: string): void {
  // The other two name pages of their own, and nothing waits for them.
  const { t } = useTranslation(['chrome', 'command', 'alerts'], { useSuspense: false });
  const matches = matchRoutes(useContext(RouteTableContext), useLocation()) ?? [];
  const titleKey = matches
    .map(({ route, params }) => {
      const key = (route.handle as RouteHandle | undefined)?.titleKey;
      return typeof key === 'function' ? key(params) : key;
    })
    .filter(Boolean)
    .pop();

  useEffect(() => {
    const title = titleKey ? t('page.title', { page: t(titleKey) }) : otherwise;
    if (title) document.title = title;
  }, [titleKey, otherwise, t]);
}
