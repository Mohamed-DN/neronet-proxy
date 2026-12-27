import { useContext, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { matchRoutes, useLocation } from 'react-router';

import { RouteTableContext } from './routeTable';

/** Set on a route to name the page in the document title. */
export interface RouteHandle {
  titleKey?: string;
}

/**
 * "Page · NeroNet" from the route's handle, for both frames. `otherwise` is the title of a route that names no page;
 * without it such a route is left to name itself.
 */
export function usePageTitle(otherwise?: string): void {
  const { t } = useTranslation('chrome');
  const matches = matchRoutes(useContext(RouteTableContext), useLocation()) ?? [];
  const titleKey = matches
    .map((match) => (match.route.handle as RouteHandle | undefined)?.titleKey)
    .filter(Boolean)
    .pop();

  useEffect(() => {
    const title = titleKey ? t('page.title', { page: t(titleKey) }) : otherwise;
    if (title) document.title = title;
  }, [titleKey, otherwise, t]);
}
